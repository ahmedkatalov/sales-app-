import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Bluetooth, Download, Printer, Send, Usb } from "lucide-react";
import { get, post } from "../api";
import {
  connectBluetoothPrinter, getBluetoothPrinterSnapshot, sendBluetoothPrinterData, useBluetoothPrinter,
} from "../utils/bluetoothPrinter";
import { formatMoney } from "../utils/format";
import { encodeBluetoothReceipt, getReceiptPaperWidth } from "../utils/receiptRaster";
import { encodeP83Receipt, encodeP83UsbReceipt } from "../utils/p83Receipt";
import {
  connectP83UsbPrinter, getP83UsbPrinterSnapshot, sendP83UsbPrinterData, useP83UsbPrinter,
} from "../utils/p83UsbPrinter";
import { buildReceiptPdf } from "../utils/receiptPdf";
import { downloadReceiptPdf, getReceiptExportSettings } from "../utils/receiptExport";
import Modal from "./Modal";
import "./PurchaseReceiptDialog.css";

const rubles = (value) => `${formatMoney(value)} ₽`;
const quantity = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 6 });
const receiptDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
const deliveryText = {
  sent: "Программа приняла данные о покупке.",
  failed: "Оплата прошла. Программа не подтвердила получение данных.",
  pending: "Отправка данных ещё не подтверждена.",
  blocked: "Эта покупка была отправлена на другой адрес программы. Проверьте её в программе выдачи чеков.",
};

function ReceiptBody({ receipt, printable = false }) {
  const date = new Date(receipt.createdAt);
  const cash = receipt.paymentType === "cash";
  const hasCashGiven = cash && receipt.cashGiven > 0;
  return <article className="purchase-receipt">
    <header>
      {printable && <p>Подтверждение покупки</p>}
      <strong>{receipt.shopName || "Okvion Sales"}</strong>
      <p>№{receipt.saleId}{Number.isFinite(date.getTime()) ? ` · ${receiptDate.format(date)}` : ""}</p>
    </header>
    <ul className="purchase-receipt-items">
      {receipt.items.map((item, index) => <li key={index}>
        <div><strong>{item.name}</strong><small>{quantity.format(item.qty)} × {rubles(item.price)}</small></div>
        <span>{rubles(item.total)}</span>
      </li>)}
    </ul>
    <dl className="purchase-receipt-totals">
      {receipt.discountAmount > 0 && <>
        <div><dt>До скидки</dt><dd>{rubles(receipt.subtotal)}</dd></div>
        <div><dt>Скидка</dt><dd>−{rubles(receipt.discountAmount)}</dd></div>
      </>}
      <div className="purchase-receipt-paid"><dt>Оплачено</dt><dd>{rubles(receipt.total)}</dd></div>
      <div><dt>Способ оплаты</dt><dd>{cash ? "Наличные" : "Перевод"}</dd></div>
      {hasCashGiven && <>
        <div><dt>Получено</dt><dd>{rubles(receipt.cashGiven)}</dd></div>
        <div><dt>Сдача</dt><dd>{rubles(Math.max(0, receipt.cashGiven - receipt.total))}</dd></div>
      </>}
    </dl>
  </article>;
}

export default function PurchaseReceiptDialog({ saleId, initialReceipt = null, onClose }) {
  const [receipt, setReceipt] = useState(initialReceipt);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [printFeedback, setPrintFeedback] = useState("");
  const bluetoothPrinter = useBluetoothPrinter();
  const usbPrinter = useP83UsbPrinter();
  const exportSettings = getReceiptExportSettings();
  const isP83 = exportSettings.printer === "p83";
  const isUsb = isP83 && exportSettings.transport === "usb";
  const printer = isUsb ? usbPrinter : bluetoothPrinter;
  const directReady = printer.status === "connected" && (isUsb || printer.model === exportSettings.printer);
  const canPrintDirect = directReady || (isP83 && printer.supported);
  const DirectPrintIcon = isUsb ? Usb : Bluetooth;
  const directPrintLabel = isUsb ? "Печатать на P83 по USB" : isP83 ? "Печатать на P83" : "Печать по Bluetooth";
  const path = `/sales/${saleId}/receipt`;

  useEffect(() => {
    if (initialReceipt) return;
    let active = true;
    get(path).then((result) => {
      if (active) setReceipt(result);
    }).catch((failure) => {
      if (active) setError(failure.message || "Не удалось открыть подтверждение покупки.");
    });
    return () => { active = false; };
  }, [path, initialReceipt]);

  const send = async () => {
    setSending(true);
    setError("");
    try {
      setReceipt(await post(`${path}/send`, {}));
    } catch (failure) {
      setError(failure.message || "Не удалось передать данные в программу.");
    } finally {
      setSending(false);
    }
  };
  const printDirect = async () => {
    setPrinting(true);
    setError("");
    setPrintFeedback("");
    try {
      if (isUsb) {
        const connected = await connectP83UsbPrinter();
        const { deviceName, error: connectionError } = getP83UsbPrinterSnapshot();
        if (!connected) {
          setError(connectionError);
          return;
        }
        await sendP83UsbPrinterData(encodeP83UsbReceipt(receipt, exportSettings.format, deviceName));
      } else {
        if (isP83 && !(await connectBluetoothPrinter("p83"))) {
          setError(getBluetoothPrinterSnapshot().error);
          return;
        }
        const data = isP83
          ? encodeP83Receipt(receipt, exportSettings.format, getBluetoothPrinterSnapshot().deviceName)
          : encodeBluetoothReceipt(receipt, getReceiptPaperWidth());
        await sendBluetoothPrinterData(data, exportSettings.printer);
      }
      setPrintFeedback("Чек отправлен на принтер. Проверьте ленту.");
    } catch (failure) {
      setError(failure.message || "Не удалось отправить чек на принтер.");
    } finally {
      setPrinting(false);
    }
  };
  const exportPdf = async () => {
    setExporting(true);
    setError("");
    setPrintFeedback("");
    try {
      const file = await buildReceiptPdf(receipt, exportSettings.format);
      downloadReceiptPdf(file, `okvion-receipt-${receipt.saleId}.pdf`);
    } catch (failure) {
      setError(failure.message || "Не удалось подготовить PDF.");
    } finally {
      setExporting(false);
    }
  };
  const canSend = receipt && ["failed", "pending"].includes(receipt.delivery);
  return createPortal(<>
    <Modal title="Подтверждение покупки" legacyLight={false} zIndex={75} onClose={onClose}
      footer={receipt && <div className="purchase-receipt-actions">
        {canSend && <button type="button" className="purchase-receipt-send" disabled={sending} onClick={send}>
          <Send size={16} />{sending ? "Отправляем…" : "Отправить в программу"}
        </button>}
        <button type="button" className={canPrintDirect ? "purchase-receipt-send" : "workspace-primary"} disabled={printing || exporting} onClick={() => window.print()}><Printer size={16} />Печать / PDF</button>
        {!isP83 && <button type="button" className="purchase-receipt-send" disabled={exporting || printing} onClick={exportPdf}>
          <Download size={16} />{exporting ? "Готовим PDF…" : "Скачать PDF"}
        </button>}
        {canPrintDirect && <button type="button" className="workspace-primary" disabled={printer.printing || printer.status === "connecting" || printing || exporting} onClick={printDirect}>
          <DirectPrintIcon size={16} />{printing ? "Отправляем…" : directPrintLabel}
        </button>}
      </div>}>
      {error && <p className="purchase-receipt-status is-error" role="alert">{error}</p>}
      {printFeedback && <p className="purchase-receipt-status" role="status">{printFeedback}</p>}
      {isP83 && !printer.supported && <p className="purchase-receipt-status">Для прямой печати {isUsb ? "по USB " : ""}с Android откройте Okvion в Chrome.</p>}
      {!receipt && !error && <p className="purchase-receipt-status" role="status">Загружаем покупку…</p>}
      {receipt && <>
        {deliveryText[receipt.delivery] && <p className="purchase-receipt-status" role="status">{deliveryText[receipt.delivery]}</p>}
        <ReceiptBody receipt={receipt} />
      </>}
    </Modal>
    {receipt && <div className="purchase-receipt-print" aria-hidden="true"><ReceiptBody receipt={receipt} printable /></div>}
  </>, document.body);
}
