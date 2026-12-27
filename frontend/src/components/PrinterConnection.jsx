import { useState } from "react";
import { createPortal } from "react-dom";
import { Bluetooth, Check, Printer, Usb } from "lucide-react";
import { disconnectBluetoothPrinter, restoreBluetoothPrinter } from "../utils/bluetoothPrinter";
import { isNativeApp } from "../utils/nativeTools.js";
import { encodeBluetoothPrinterTest, getReceiptPaperWidth, setReceiptPaperWidth } from "../utils/receiptRaster";
import { encodeP83PrinterTest, encodeP83UsbPrinterTest } from "../utils/p83Receipt";
import { disconnectP83UsbPrinter, restoreP83UsbPrinter } from "../utils/p83UsbPrinter";
import { setReceiptExportSettings } from "../utils/receiptExport";
import { RECEIPT_PRINTER_MODES, receiptPrintStyle, useReceiptPrinter } from "../utils/receiptPrinter";
import { TEST_RECEIPT, TEST_RECEIPT_TITLE } from "../utils/testReceipt";
import Modal from "./Modal";
import ReceiptBody from "./ReceiptBody";
import "./PrinterConnection.css";
import "./PurchaseReceiptDialog.css";

const formatOptions = [
  ["a4", "A4"], ["53", "Рулон 53 мм"], ["58", "Рулон 58 мм"], ["80", "Рулон 80 мм"],
];

export default function PrinterConnection() {
  const nativeApp = isNativeApp();
  const printer = useReceiptPrinter();
  const { active, busy, connected, connecting, isP83, isUsb, method, mode, settings, state, stateLabel, systemPrint } = printer;
  const [paperWidth, setPaperWidth] = useState(getReceiptPaperWidth);
  const [systemTest, setSystemTest] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [testing, setTesting] = useState(false);
  const ConnectionIcon = systemPrint ? Printer : isUsb ? Usb : Bluetooth;
  const unavailable = !systemPrint && !active.supported;
  const paperFormat = systemPrint || isP83 ? settings.format : String(paperWidth);
  const paperLabel = paperFormat === "a4" ? "A4" : `${paperFormat} мм`;
  const availableFormats = formatOptions.filter(([value]) => systemPrint || (isP83
    ? value !== "58"
    : value === "58" || value === "80"));
  const connectionNote = unavailable
    ? `Откройте Okvion в Chrome с поддержкой ${method} или выберите системную печать.`
    : isUsb
      ? isP83
        ? "Подключите включённый P83 кабелем передачи данных. Он может отображаться как USB Composite Device."
        : "Подключите принтер, который поддерживает ESC/POS по USB."
      : nativeApp
        ? "Сначала выполните сопряжение в настройках Bluetooth на Android. Затем нажмите «Подключить по Bluetooth» и выберите принтер из списка сопряжённых устройств."
        : "Включите принтер и выберите его в списке Bluetooth. Если канал занят, закройте другие программы печати.";

  async function changeMode(event) {
    const next = RECEIPT_PRINTER_MODES.find(({ value }) => value === event.target.value);
    const closing = [disconnectBluetoothPrinter(), disconnectP83UsbPrinter()];
    // Both native transports use a single worker, which accepts one command at a time.
    if (nativeApp) await Promise.all(closing);
    setReceiptExportSettings({
      printer: next.printer,
      transport: next.transport,
      format: next.printer === "p83" && settings.format === "58" ? "a4" : settings.format,
    });
    if (next.transport === "usb") void restoreP83UsbPrinter();
    else if (next.printer !== "browser") void restoreBluetoothPrinter();
    setFeedback(null);
  }

  function changePaper(event) {
    const { value } = event.target;
    if (isP83 || systemPrint) setReceiptExportSettings({ ...settings, format: value });
    else {
      setPaperWidth(Number(value));
      setReceiptPaperWidth(Number(value));
    }
    setFeedback(null);
  }

  const testPrinter = async () => {
    setFeedback(null);
    if (systemPrint) {
      setSystemTest(true);
      return;
    }
    setTesting(true);
    try {
      const data = isP83
        ? (isUsb ? encodeP83UsbPrinterTest : encodeP83PrinterTest)(settings.format, active.deviceName)
        : encodeBluetoothPrinterTest(paperWidth);
      await printer.send(data);
      setFeedback({ text: "Пробный чек передан. Проверьте ленту." });
    } catch (failure) {
      setFeedback({ error: failure.message || "Не удалось отправить пробный чек." });
    } finally {
      setTesting(false);
    }
  };

  function connect(chooseDevice = false) {
    setFeedback(null);
    void printer.connect({ chooseDevice });
  }

  function disconnect() {
    setFeedback(null);
    void printer.disconnect();
  }

  return <div className="printer-connection">
    <div className="printer-connection-device" role="status">
      <span className="printer-connection-icon"><ConnectionIcon size={20} aria-hidden="true" /></span>
      <div>
        <strong>{connected ? active.deviceName || mode.label : mode.label}</strong>
        <span className="printer-connection-state" data-state={state}>
          {!systemPrint && <i aria-hidden="true" />}
          {systemPrint ? "Принтер выбирается в окне устройства" : stateLabel}
        </span>
      </div>
    </div>

    <div className="printer-connection-fields">
      <label className="printer-connection-paper">
        <span>Способ печати</span>
        <select value={mode.value} disabled={busy || testing} onChange={changeMode}>
          {RECEIPT_PRINTER_MODES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className="printer-connection-paper">
        <span>Формат бумаги</span>
        <select value={paperFormat} disabled={busy || testing} onChange={changePaper}>
          {availableFormats.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </div>

    {systemPrint && <p className="printer-connection-note">Подходит для USB- и сетевых принтеров, которые уже настроены в телефоне или компьютере.</p>}
    {!systemPrint && !connected && <p className="printer-connection-note">{connectionNote}</p>}
    {!systemPrint && (active.error || feedback?.error) && <p className="printer-connection-error" role="alert">{feedback?.error || active.error}</p>}
    {feedback?.text && connected && <p className="printer-connection-result" role="status"><Check size={16} />{feedback.text}</p>}

    <div className="printer-connection-actions">
      {(systemPrint || connected) && <button type="button" className="workspace-primary" disabled={busy || testing} onClick={testPrinter}>
        <Printer size={16} />{testing ? "Отправляем…" : "Пробный чек"}
      </button>}
      {!systemPrint && active.supported && !connected && <button type="button" className="workspace-primary" disabled={busy || testing} onClick={() => connect()}>
        <ConnectionIcon size={16} />{connecting ? "Подключаем…" : `Подключить по ${method}`}
      </button>}
      {!systemPrint && active.supported && (connected || (!nativeApp && active.error)) && <button type="button" className="printer-connection-button" disabled={busy || testing} onClick={() => connect(true)}>
        {connected ? "Выбрать другой принтер" : "Выбрать принтер заново"}
      </button>}
      {connected && <button type="button" className="printer-connection-button" disabled={busy || testing} onClick={disconnect}>Отключить</button>}
    </div>

    <details className="printer-connection-help">
      <summary>Совместимость и подключение</summary>
      <ul className="printer-connection-note">
        <li><strong>Системная печать.</strong> Принтер устанавливается в системе. Размер ленты в драйвере должен совпадать с форматом чека.</li>
        <li><strong>ESC/POS.</strong> {nativeApp
          ? "Поддерживаются USB и Bluetooth Classic (SPP). В приложении нет поддержки Bluetooth LE. Для Xprinter P83 выберите подключение по USB."
          : "Для прямой печати нужен USB-интерфейс принтера или Bluetooth LE с профилем 18F0 / 2AF1. Для Xprinter P83 выберите его модель."}</li>
        <li><strong>USB на Android.</strong> Включите принтер, используйте кабель передачи данных и OTG, если он нужен телефону.</li>
        <li><strong>Повторный вход.</strong> Okvion восстанавливает ранее разрешённое подключение. После отзыва разрешения принтер нужно выбрать снова.</li>
      </ul>
    </details>

    {systemTest && createPortal(<>
      <Modal title={TEST_RECEIPT_TITLE} legacyLight={false} zIndex={76} onClose={() => setSystemTest(false)}
        footer={<button type="button" className="workspace-primary" onClick={() => window.print()}><Printer size={16} />Открыть меню печати</button>}>
        <ReceiptBody receipt={TEST_RECEIPT} testPaperLabel={paperLabel} />
        <p className="printer-connection-note">Выберите принтер и размер бумаги в окне печати устройства.</p>
      </Modal>
      <div className="purchase-receipt-print" style={receiptPrintStyle(settings.format)} aria-hidden="true">
        <ReceiptBody receipt={TEST_RECEIPT} testPaperLabel={paperLabel} />
      </div>
    </>, document.body)}
  </div>;
}
