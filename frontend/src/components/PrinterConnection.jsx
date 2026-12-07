import { useState } from "react";
import { createPortal } from "react-dom";
import { Bluetooth, Check, Printer, Usb } from "lucide-react";
import {
  connectBluetoothPrinter, disconnectBluetoothPrinter, sendBluetoothPrinterData, useBluetoothPrinter,
} from "../utils/bluetoothPrinter";
import { encodeBluetoothPrinterTest, getReceiptPaperWidth, setReceiptPaperWidth } from "../utils/receiptRaster";
import { encodeP83PrinterTest, encodeP83UsbPrinterTest } from "../utils/p83Receipt";
import {
  connectP83UsbPrinter, disconnectP83UsbPrinter, restoreP83UsbPrinter, sendP83UsbPrinterData, useP83UsbPrinter,
} from "../utils/p83UsbPrinter";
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
  const bluetoothPrinter = useBluetoothPrinter();
  const usbPrinter = useP83UsbPrinter();
  const [paperWidth, setPaperWidth] = useState(getReceiptPaperWidth);
  const [systemTest, setSystemTest] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [testing, setTesting] = useState(false);
  const [exportSettings, setExportSettings] = useState(getReceiptExportSettings);
  const isP83 = exportSettings.printer === "p83";
  const isUsb = isP83 && exportSettings.transport === "usb";
  const { supported, status, model, deviceName, printing, error } = isUsb ? usbPrinter : bluetoothPrinter;
  const connected = status === "connected" && (isUsb || model === exportSettings.printer);
  const connecting = status === "connecting";
  const method = isUsb ? "USB" : "Bluetooth";
  const ConnectionIcon = isUsb ? Usb : Bluetooth;
  let connectionNote = "Выберите включённый принтер. Сайт подключается к совместимым моделям BLE с ESC/POS.";
  if (isUsb) {
    connectionNote = supported
      ? "Подключите включённый P83 кабелем передачи данных. В Chrome он может называться P83 или USB Composite Device."
      : "Для подключения по USB откройте Okvion в Chrome на Android.";
  } else if (isP83) {
    connectionNote = supported
      ? "Включите P83 и выберите его в списке Bluetooth. Если он занят другим приложением, закройте его."
      : "Для прямой печати с Android откройте Okvion в Chrome.";
  } else if (!supported) {
    connectionNote = "Через меню печати телефона можно выбрать системный принтер. Для других Bluetooth-моделей используйте приложение производителя.";
  }

  const changePaper = (event) => {
    const width = Number(event.target.value);
    setPaperWidth(width);
    setReceiptPaperWidth(width);
    setFeedback(null);
  };
  const changeExportSettings = (changes) => {
    const next = { ...exportSettings, ...changes };
    const changedConnection = changes.printer || changes.transport;
    if (changedConnection) {
      disconnectBluetoothPrinter();
      void disconnectP83UsbPrinter();
    }
    setExportSettings(next);
    setReceiptExportSettings(next);
    if (changedConnection) void restoreP83UsbPrinter();
    setFeedback(null);
  };
  const testPrinter = async () => {
    setFeedback(null);
    setTesting(true);
    try {
      if (isUsb) {
        await sendP83UsbPrinterData(encodeP83UsbPrinterTest(exportSettings.format, deviceName));
      } else {
        const data = isP83
          ? encodeP83PrinterTest(exportSettings.format, deviceName)
          : encodeBluetoothPrinterTest(paperWidth);
        await sendBluetoothPrinterData(data, exportSettings.printer);
      }
      setFeedback({ text: "Данные отправлены. Проверьте ленту." });
    } catch (failure) {
      setFeedback({ error: failure.message || "Не удалось отправить пробную печать." });
    } finally {
      setTesting(false);
    }
  };
  const connect = () => {
    setFeedback(null);
    if (isUsb) void connectP83UsbPrinter();
    else void connectBluetoothPrinter(exportSettings.printer);
  };
  const disconnect = () => {
    setFeedback(null);
    if (isUsb) void disconnectP83UsbPrinter({ pauseReconnect: true });
    else disconnectBluetoothPrinter();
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
    {isP83 && <label className="printer-connection-paper">
      <span>Подключение P83</span>
      <select value={exportSettings.transport} disabled={connecting || printing || testing}
        onChange={(event) => changeExportSettings({ transport: event.target.value })}>
        <option value="usb">USB‑C · кабель</option>
        <option value="bluetooth">Bluetooth</option>
      </select>
    </label>}
    <div className="printer-connection-device" role="status">
      <span className="printer-connection-icon"><ConnectionIcon size={20} aria-hidden="true" /></span>
      <div>
        <strong>{(connected && deviceName) || (isP83 ? "Xprinter P83" : "Bluetooth-принтер")}</strong>
        <span className="printer-connection-state" data-connected={connected}>
          <i aria-hidden="true" />
          {connected ? `Подключён к Okvion по ${method}` : connecting ? "Подключаем…" : supported ? "Не подключён к Okvion" : `${method} недоступен в этом браузере`}
        </span>
      </div>
    </div>
    {!connected && <p className="printer-connection-note">{connectionNote}</p>}
    {(error || feedback?.error) && <p className="printer-connection-error" role="alert">{feedback?.error || error}</p>}
    {feedback?.text && connected && <p className="printer-connection-result" role="status"><Check size={16} />{feedback.text}</p>}
    {isUsb && supported && !connected && <details className="printer-connection-help">
      <summary>Принтер не появился в списке</summary>
      <p className="printer-connection-note">Проверьте кабель передачи данных. Если в настройках телефона есть переключатель OTG, включите его. Для комплекта с USB‑A используйте переходник USB‑C OTG.</p>
    </details>}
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
        <button type="button" className="workspace-primary" disabled={printing || testing} onClick={testPrinter}>
          <Printer size={16} />{testing ? "Отправляем…" : `Пробный чек по ${method}`}
        </button>
        <button type="button" className="printer-connection-button" disabled={printing || testing} onClick={disconnect}>Отключить</button>
      </> : <button type="button" className="workspace-primary" disabled={connecting || printing} onClick={connect}>
        <ConnectionIcon size={16} />{connecting ? "Подключаем…" : `Подключить по ${method}`}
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
