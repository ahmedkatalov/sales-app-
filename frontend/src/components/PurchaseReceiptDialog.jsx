import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Bluetooth, Download, Printer, Send, Usb } from "lucide-react";
import { get, post } from "../api";
import { encodeBluetoothReceipt, getReceiptPaperWidth } from "../utils/receiptRaster";
import { encodeP83Receipt, encodeP83UsbReceipt } from "../utils/p83Receipt";
import { buildReceiptPdf } from "../utils/receiptPdf";
import { downloadReceiptPdf } from "../utils/receiptExport";
import { receiptPrintStyle, useReceiptPrinter } from "../utils/receiptPrinter";
import Modal from "./Modal";
import ReceiptBody from "./ReceiptBody";
import "./PurchaseReceiptDialog.css";

const deliveryText = {
  sent: "Программа приняла данные о покупке.",
  failed: "Оплата прошла. Программа не подтвердила получение данных.",
  pending: "Отправка данных ещё не подтверждена.",
  blocked: "Эта покупка была отправлена на другой адрес программы. Проверьте её в программе выдачи чеков.",
};

export default function PurchaseReceiptDialog({ saleId, initialReceipt = null, onClose }) {
  const [receipt, setReceipt] = useState(initialReceipt);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [printFeedback, setPrintFeedback] = useState("");
  const printer = useReceiptPrinter();
  const { active, isP83, isUsb, method, settings, systemPrint } = printer;
  const canPrintDirect = !systemPrint && active.supported;
  const DirectPrintIcon = isUsb ? Usb : Bluetooth;
  const directPrintLabel = `Печатать по ${method}`;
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
      if (!await printer.connect()) {
        setError(printer.getSnapshot().error);
        return;
      }
      const { deviceName } = printer.getSnapshot();
      const bytes = isP83
        ? (isUsb ? encodeP83UsbReceipt : encodeP83Receipt)(receipt, settings.format, deviceName)
        : encodeBluetoothReceipt(receipt, getReceiptPaperWidth());
      await printer.send(bytes);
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
      const file = await buildReceiptPdf(receipt, systemPrint || isP83 ? settings.format : getReceiptPaperWidth());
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
        {canPrintDirect && <button type="button" className="workspace-primary" disabled={printer.busy || printing || exporting} onClick={printDirect}>
          <DirectPrintIcon size={16} />{printing ? "Отправляем…" : directPrintLabel}
        </button>}
        <button type="button" className={canPrintDirect ? "purchase-receipt-send" : "workspace-primary"} disabled={printing || exporting} onClick={() => window.print()}><Printer size={16} />Системная печать</button>
        <button type="button" className="purchase-receipt-send" disabled={exporting || printing} onClick={exportPdf}>
          <Download size={16} />{exporting ? "Готовим PDF…" : "Скачать PDF"}
        </button>
      </div>}>
      {error && <p className="purchase-receipt-status is-error" role="alert">{error}</p>}
      {printFeedback && <p className="purchase-receipt-status" role="status">{printFeedback}</p>}
      {!systemPrint && !active.supported && <p className="purchase-receipt-status">{printer.stateLabel}. Откройте системную печать или сохраните PDF.</p>}
      {canPrintDirect && !error && !printFeedback && <p className="purchase-receipt-status" role="status">{printer.stateLabel}{printer.connected && active.deviceName ? ` · ${active.deviceName}` : ""}</p>}
      {!receipt && !error && <p className="purchase-receipt-status" role="status">Загружаем покупку…</p>}
      {receipt && <>
        {deliveryText[receipt.delivery] && <p className="purchase-receipt-status" role="status">{deliveryText[receipt.delivery]}</p>}
        <ReceiptBody receipt={receipt} />
      </>}
    </Modal>
    {receipt && <div className="purchase-receipt-print" style={receiptPrintStyle(systemPrint || isP83 ? settings.format : getReceiptPaperWidth())}
      aria-hidden="true"><ReceiptBody receipt={receipt} printable /></div>}
  </>, document.body);
}
