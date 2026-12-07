import { useState } from "react";
import { createPortal } from "react-dom";
import { Bluetooth, Check, Download, Printer } from "lucide-react";
import {
  connectBluetoothPrinter, disconnectBluetoothPrinter, sendBluetoothPrinterData, useBluetoothPrinter,
} from "../utils/bluetoothPrinter";
import { encodeBluetoothPrinterTest, getReceiptPaperWidth, setReceiptPaperWidth } from "../utils/receiptRaster";
import { buildTestReceiptPdf } from "../utils/receiptPdf";
import { downloadReceiptPdf, getReceiptExportSettings, setReceiptExportSettings } from "../utils/receiptExport";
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
  const { supported, status, deviceName, printing, error } = useBluetoothPrinter();
  const [paperWidth, setPaperWidth] = useState(getReceiptPaperWidth);
  const [systemTest, setSystemTest] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [testing, setTesting] = useState(false);
  const [exportSettings, setExportSettings] = useState(getReceiptExportSettings);
  const connected = status === "connected";
  const connecting = status === "connecting";

  const changePaper = (event) => {
    const width = Number(event.target.value);
    setPaperWidth(width);
    setReceiptPaperWidth(width);
    setFeedback(null);
  };
  const changeExportSettings = (changes) => {
    const next = { ...exportSettings, ...changes };
    if (changes.printer === "p83") disconnectBluetoothPrinter();
    setExportSettings(next);
    setReceiptExportSettings(next);
    setFeedback(null);
  };
  const testPdf = async () => {
    setFeedback(null);
    setTesting(true);
    try {
      const file = await buildTestReceiptPdf(exportSettings.format);
      downloadReceiptPdf(file, "okvion-test.pdf");
      setFeedback({ text: "Откройте okvion-test.pdf в XLife Pro." });
    } catch (failure) {
      setFeedback({ error: failure.message || "Не удалось подготовить пробный PDF." });
    } finally {
      setTesting(false);
    }
  };
  const testBluetooth = async () => {
    setFeedback(null);
    setTesting(true);
    try {
      await sendBluetoothPrinterData(encodeBluetoothPrinterTest(paperWidth));
      setFeedback({ text: "Данные отправлены. Проверьте ленту." });
    } catch (failure) {
      setFeedback({ error: failure.message || "Не удалось отправить пробную печать." });
    } finally {
      setTesting(false);
    }
  };
  const connect = () => {
    setFeedback(null);
    connectBluetoothPrinter();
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
    {exportSettings.printer === "p83" ? <>
      <div className="printer-connection-device">
        <span className="printer-connection-icon"><Printer size={20} aria-hidden="true" /></span>
        <div><strong>Xprinter P83</strong><span className="printer-connection-state">Подключение проверяется в XLife Pro</span></div>
      </div>
      <p className="printer-connection-note">В XLife Pro выберите категорию A4-принтеров, затем нажмите «Не подключён» и выберите P83. PDF открывается через «Печать документов».</p>
      <div className="printer-connection-links">
        <a href="https://play.google.com/store/apps/details?id=com.yoyinprintera4.app" target="_blank" rel="noreferrer">XLife Pro для Android</a>
        <a href="https://apps.apple.com/ru/app/xlife-pro/id1585620114" target="_blank" rel="noreferrer">XLife Pro для iPhone</a>
      </div>
      <label className="printer-connection-paper">
        <span>Бумага в P83</span>
        <select value={exportSettings.format} disabled={testing}
          onChange={(event) => changeExportSettings({ format: event.target.value })}>
          <option value="a4">A4</option>
          <option value="53">Рулон 53 мм</option>
          <option value="80">Рулон 80 мм</option>
        </select>
      </label>
      <div className="printer-connection-actions">
        <button type="button" className="workspace-primary" disabled={testing} onClick={testPdf}>
          <Download size={16} />{testing ? "Готовим PDF…" : "Скачать пробный PDF"}
        </button>
      </div>
      {feedback?.error && <p className="printer-connection-error" role="alert">{feedback.error}</p>}
      {feedback?.text && <p className="printer-connection-result" role="status"><Check size={16} />{feedback.text}</p>}
    </> : <>
      <div className="printer-connection-device" role="status">
        <span className="printer-connection-icon"><Bluetooth size={20} aria-hidden="true" /></span>
        <div>
          <strong>{connected ? deviceName || "Bluetooth-принтер" : "Bluetooth-принтер"}</strong>
          <span className="printer-connection-state" data-connected={connected}>
            <i aria-hidden="true" />
            {connected ? "Подключён к этому браузеру" : connecting ? "Подключаем…" : supported ? "Не подключён к сайту" : "Статус Bluetooth недоступен в этом браузере"}
          </span>
        </div>
      </div>
      <p className="printer-connection-note">
        {supported
          ? "Выберите включённый принтер. Сайт подключается к совместимым моделям BLE с ESC/POS."
          : "Через меню печати телефона можно выбрать системный принтер. Для других Bluetooth-моделей используйте приложение производителя."}
      </p>
      {(error || feedback?.error) && <p className="printer-connection-error" role="alert">{feedback?.error || error}</p>}
      {feedback?.text && connected && <p className="printer-connection-result" role="status"><Check size={16} />{feedback.text}</p>}
      {connected && <label className="printer-connection-paper">
        <span>Ширина ленты</span>
        <select value={paperWidth} disabled={printing || testing} onChange={changePaper}>
          <option value={58}>58 мм</option>
          <option value={80}>80 мм</option>
        </select>
      </label>}
      <div className="printer-connection-actions">
        {supported && (connected ? <>
          <button type="button" className="workspace-primary" disabled={printing || testing} onClick={testBluetooth}>
            <Printer size={16} />{testing ? "Отправляем…" : "Пробный чек по Bluetooth"}
          </button>
          <button type="button" className="printer-connection-button" disabled={printing || testing} onClick={disconnect}>Отключить</button>
        </> : <button type="button" className="workspace-primary" disabled={connecting} onClick={connect}>
          <Bluetooth size={16} />{connecting ? "Подключаем…" : "Подключить по Bluetooth"}
        </button>)}
        <button type="button" className="printer-connection-button" disabled={printing || testing} onClick={() => setSystemTest(true)}>
          <Printer size={16} />Пробная печать через телефон
        </button>
      </div>
      {systemTest && createPortal(<>
        <Modal title="Пробная печать" legacyLight={false} zIndex={76} onClose={() => setSystemTest(false)}
          footer={<button type="button" className="workspace-primary" onClick={() => window.print()}><Printer size={16} />Открыть меню печати</button>}>
          <TestPrintContent />
          <p className="printer-connection-note">Выберите принтер в меню телефона. Здесь используется системная печать.</p>
        </Modal>
        <div className="purchase-receipt-print" aria-hidden="true"><TestPrintContent /></div>
      </>, document.body)}
    </>}
  </div>;
}
