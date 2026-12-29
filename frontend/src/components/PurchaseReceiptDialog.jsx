import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bluetooth, Download, Network, Printer, Send, Share, Usb } from "lucide-react";
import { get, post, workspaceAccountId } from "../api";
import { printPaidReceipt, printReceiptJob, shouldAutoPrint } from "../utils/receiptPrintJob";
import { buildReceiptPdf } from "../utils/receiptPdf";
import { canShareReceiptPdf, downloadReceiptPdf, shareReceiptPdf } from "../utils/receiptExport";
import { receiptPrintStyle, systemPrintReceipt, systemPrinterLabel, useReceiptPrinter } from "../utils/receiptPrinter";
import Modal from "./Modal";
import ReceiptBody from "./ReceiptBody";
import "./PurchaseReceiptDialog.css";

const deliveryText = {
  sent: "Программа приняла данные о покупке.",
  failed: "Оплата прошла. Программа не подтвердила получение данных.",
  pending: "Отправка данных ещё не подтверждена.",
  blocked: "Эта покупка была отправлена на другой адрес программы. Проверьте её в программе выдачи чеков.",
};
const noConfirmation = "P83 не подтвердил завершение печати. Проверьте ленту перед повтором.";

export default function PurchaseReceiptDialog({ saleId, initialReceipt = null, onClose }) {
  const [receipt, setReceipt] = useState(initialReceipt);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [canShare] = useState(canShareReceiptPdf);
  const [printFeedback, setPrintFeedback] = useState("");
  const printer = useReceiptPrinter();
  const { active, driver, isP83, isUsb, settings, systemPrint, station, epson } = printer;
  const [openedAt] = useState(settings.pointId);
  const wrongPoint = openedAt !== settings.pointId || (receipt?.pointId && String(receipt.pointId) !== String(settings.pointId));
  const paper = !driver || isP83 ? settings.format : settings.paperWidth;
  const DirectPrintIcon = station || epson ? Network : isUsb || settings.printer === "serial" ? Usb : Bluetooth;
  const directPrintLabel = station ? "На станцию" : epson ? "На Epson" : `Печать · ${driver?.method}`;
  const success = "Чек передан на принтер. Проверьте ленту.";
  // Only fresh checkout responses contain initialReceipt. History is always manual.
  const [checkout] = useState(() => !wrongPoint && shouldAutoPrint(settings, initialReceipt) ? { settings, initialReceipt } : null);
  const [printing, setPrinting] = useState(!!checkout);
  const path = `/sales/${saleId}/receipt`;
  const mounted = useRef(false);
  const started = useRef(false);
  const finishAutomatic = useEffectEvent(report => {
    if (report?.idleConfirmed === false) window.notify?.(`Чек №${saleId} передан. ${noConfirmation}`, "warning");
    else if (mounted.current) window.notify?.(`Чек №${saleId} передан на принтер`, "success");
    if (mounted.current) onClose();
  });

  useEffect(() => {
    if (!checkout || wrongPoint) return;
    mounted.current = true;
    if (!started.current) {
      started.current = true;
      printPaidReceipt(checkout.settings, checkout.initialReceipt).then(finishAutomatic).catch(failure => {
        const message = `Оплата прошла. Чек №${saleId}. ${failure.message || "Проверьте принтер."}`;
        if (mounted.current) {
          setError(message);
          setPrinting(false);
        } else window.notify?.(message, "warning");
      });
    }
    return () => { mounted.current = false; };
  }, [checkout, saleId, wrongPoint]);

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
      const report = await printReceiptJob(settings, { receipt });
      setPrintFeedback(report?.idleConfirmed === false ? noConfirmation : success);
    } catch (failure) {
      setError(failure.message || "Не удалось отправить чек на принтер.");
    } finally {
      setPrinting(false);
    }
  };
  const exportPdf = async (share = false) => {
    setExporting(true);
    setError("");
    setPrintFeedback("");
    try {
      const file = await buildReceiptPdf(receipt, paper);
      if (openedAt !== workspaceAccountId()) return;
      const name = `okvion-receipt-${receipt.saleId}.pdf`;
      if (share) await shareReceiptPdf(file, name);
      else downloadReceiptPdf(file, name);
    } catch (failure) {
      setError(failure.message || "Не удалось подготовить PDF.");
    } finally {
      setExporting(false);
    }
  };
  if (wrongPoint) return createPortal(
    <Modal title="Подтверждение покупки" legacyLight={false} zIndex={75} onClose={onClose}>
      <p className="purchase-receipt-status is-error" role="alert">Чек относится к другой точке. Откройте его в кассе этой точки.</p>
    </Modal>, document.body);

  const canSend = receipt && ["failed", "pending"].includes(receipt.delivery);
  const unassigned = driver && !settings.deviceId;
  return createPortal(<>
    <Modal title="Подтверждение покупки" legacyLight={false} zIndex={75} onClose={onClose}
      footer={receipt && <div className="purchase-receipt-actions">
        {canSend && <button type="button" className="purchase-receipt-send" disabled={sending} onClick={send}>
          <Send size={16} />{sending ? "Отправляем…" : "Отправить в программу"}
        </button>}
        {!systemPrint && <button type="button" className="workspace-primary" disabled={printer.busy || printer.changedDevice || unassigned || printing || exporting || (epson && !settings.epsonHost)} onClick={printDirect}>
          <DirectPrintIcon size={16} />{printing ? "Отправляем…" : printFeedback ? "Печатать ещё раз" : directPrintLabel}
        </button>}
        <button type="button" className={systemPrint ? "workspace-primary" : "purchase-receipt-send"} disabled={printing || exporting} onClick={event => systemPrintReceipt(receipt, settings, event.currentTarget)}><Printer size={16} />{systemPrinterLabel}</button>
        {canShare && <button type="button" className="purchase-receipt-send" disabled={exporting || printing} onClick={() => exportPdf(true)}>
          <Share size={16} />Открыть в приложении
        </button>}
        <button type="button" className="purchase-receipt-send" disabled={exporting || printing} onClick={() => exportPdf()}>
          <Download size={16} />{exporting ? "Готовим PDF…" : "Скачать PDF"}
        </button>
      </div>}>
      {error && <p className="purchase-receipt-status is-error" role="alert">{error}</p>}
      {printFeedback && <p className="purchase-receipt-status" role="status">{printFeedback}</p>}
      {!systemPrint && !error && !printFeedback && <p className="purchase-receipt-status" role="status">
        {printer.pointName} · {printer.printerName} · {printing ? active.progress || "Отправляем чек…" : printer.error || (unassigned ? "Привяжите принтер в настройках кассы." : printer.stateLabel)}
      </p>}
      {!receipt && !error && <p className="purchase-receipt-status" role="status">Загружаем покупку…</p>}
      {receipt && <>
        {deliveryText[receipt.delivery] && <p className="purchase-receipt-status" role="status">{deliveryText[receipt.delivery]}</p>}
        <ReceiptBody receipt={receipt} />
      </>}
    </Modal>
    {receipt && <div className="purchase-receipt-print" style={receiptPrintStyle(paper)}
      aria-hidden="true"><ReceiptBody receipt={receipt} printable /></div>}
  </>, document.body);
}
