import { useState } from "react";
import { createPortal } from "react-dom";
import { Bluetooth, Check, Printer } from "lucide-react";
import {
  connectBluetoothPrinter, disconnectBluetoothPrinter, sendBluetoothPrinterData, useBluetoothPrinter,
} from "../utils/bluetoothPrinter";
import { encodeBluetoothPrinterTest, getReceiptPaperWidth, setReceiptPaperWidth } from "../utils/receiptRaster";
import { encodeP83PrinterTest } from "../utils/p83Receipt";
import { getReceiptExportSettings, setReceiptExportSettings } from "../utils/receiptExport";
import Modal from "./Modal";
import "./PrinterConnection.css";
import "./PurchaseReceiptDialog.css";

function TestPrintContent() {
  return <article className="purchase-receipt">
    <header>
      <strong>Okvion Sales</strong>
      <p>Пробная печать</p>
    </header>
    <p className="purchase-receipt-items">Проверка принтера. Продажа не создаётся.</p>
  </article>;
}

export default function PrinterConnection() {
  const { supported, status, model, deviceName, printing, error } = useBluetoothPrinter();
  const [paperWidth, setPaperWidth] = useState(getReceiptPaperWidth);
  const [systemTest, setSystemTest] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [testing, setTesting] = useState(false);
  const [exportSettings, setExportSettings] = useState(getReceiptExportSettings);
  const isP83 = exportSettings.printer === "p83";
  const connected = status === "connected" && model === exportSettings.printer;
  const connecting = status === "connecting";

  const changePaper = (event) => {
    const width = Number(event.target.value);
    setPaperWidth(width);
    setReceiptPaperWidth(width);
    setFeedback(null);
  };
  const changeExportSettings = (changes) => {
    const next = { ...exportSettings, ...changes };
    if (changes.printer) disconnectBluetoothPrinter();
    setExportSettings(next);
    setReceiptExportSettings(next);
    setFeedback(null);
  };
  const testBluetooth = async () => {
    setFeedback(null);
    setTesting(true);
    try {
      const data = isP83
        ? encodeP83PrinterTest(exportSettings.format, deviceName)
        : encodeBluetoothPrinterTest(paperWidth);
      await sendBluetoothPrinterData(data, exportSettings.printer);
      setFeedback({ text: "Данные отправлены. Проверьте ленту." });
    } catch (failure) {
      setFeedback({ error: failure.message || "Не удалось отправить пробную печать." });
    } finally {
      setTesting(false);
    }
  };
  const connect = () => {
    setFeedback(null);
    connectBluetoothPrinter(exportSettings.printer);
  };
  const disconnect = () => {
    setFeedback(null);
    disconnectBluetoothPrinter();
  };

  return <div className="printer-connection">
    <label className="printer-connection-paper">
      <span>Модель принтера</span>
      <select value={exportSettings.printer} disabled={connecting || printing || testing}
        onChange={(event) => changeExportSettings({ printer: event.target.value })}>
        <option value="system">Другой принтер</option>
        <option value="p83">Xprinter P83</option>
      </select>
    </label>
    <div className="printer-connection-device" role="status">
      <span className="printer-connection-icon"><Bluetooth size={20} aria-hidden="true" /></span>
      <div>
        <strong>{(connected && deviceName) || (isP83 ? "Xprinter P83" : "Bluetooth-принтер")}</strong>
        <span className="printer-connection-state" data-connected={connected}>
          <i aria-hidden="true" />
          {connected ? "Подключён к Okvion" : connecting ? "Подключаем…" : supported ? "Не подключён к Okvion" : "Bluetooth недоступен в этом браузере"}
        </span>
      </div>
    </div>
    <p className="printer-connection-note">
      {isP83
        ? supported
          ? "Включите P83 и выберите его в списке Bluetooth. Если он занят другим приложением, закройте его."
          : "Для прямой печати с Android откройте Okvion в Chrome."
        : supported
          ? "Выберите включённый принтер. Сайт подключается к совместимым моделям BLE с ESC/POS."
          : "Через меню печати телефона можно выбрать системный принтер. Для других Bluetooth-моделей используйте приложение производителя."}
    </p>
    {(error || feedback?.error) && <p className="printer-connection-error" role="alert">{feedback?.error || error}</p>}
    {feedback?.text && connected && <p className="printer-connection-result" role="status"><Check size={16} />{feedback.text}</p>}
    {isP83 ? (
      <label className="printer-connection-paper">
        <span>Бумага в P83</span>
        <select value={exportSettings.format} disabled={printing || testing}
          onChange={(event) => changeExportSettings({ format: event.target.value })}>
          <option value="a4">A4</option>
          <option value="53">Рулон 53 мм</option>
          <option value="80">Рулон 80 мм</option>
        </select>
      </label>
    ) : connected && (
      <label className="printer-connection-paper">
        <span>Ширина ленты</span>
        <select value={paperWidth} disabled={printing || testing} onChange={changePaper}>
          <option value={58}>58 мм</option>
          <option value={80}>80 мм</option>
        </select>
      </label>
    )}
    <div className="printer-connection-actions">
      {supported && (connected ? <>
        <button type="button" className="workspace-primary" disabled={printing || testing} onClick={testBluetooth}>
          <Printer size={16} />{testing ? "Отправляем…" : "Пробный чек по Bluetooth"}
        </button>
        <button type="button" className="printer-connection-button" disabled={printing || testing} onClick={disconnect}>Отключить</button>
      </> : <button type="button" className="workspace-primary" disabled={connecting || printing} onClick={connect}>
        <Bluetooth size={16} />{connecting ? "Подключаем…" : "Подключить по Bluetooth"}
      </button>)}
      {!isP83 && <button type="button" className="printer-connection-button" disabled={printing || testing} onClick={() => setSystemTest(true)}>
        <Printer size={16} />Пробная печать через телефон
      </button>}
    </div>
    {systemTest && createPortal(<>
      <Modal title="Пробная печать" legacyLight={false} zIndex={76} onClose={() => setSystemTest(false)}
        footer={<button type="button" className="workspace-primary" onClick={() => window.print()}><Printer size={16} />Открыть меню печати</button>}>
        <TestPrintContent />
        <p className="printer-connection-note">Выберите принтер в меню телефона. Здесь используется системная печать.</p>
      </Modal>
      <div className="purchase-receipt-print" aria-hidden="true"><TestPrintContent /></div>
    </>, document.body)}
  </div>;
}
