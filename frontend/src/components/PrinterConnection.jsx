import Select from "./Select";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Bluetooth, Check, ChevronRight, CircleAlert, Download, MapPin, Network, Printer, Share, Unlink, Usb } from "lucide-react";
import { isNativeApp } from "../utils/nativeTools.js";
import { get } from "../api";
import { canShareReceiptPdf, downloadReceiptPdf, getReceiptExportSettings, isAppleMobile, printerBoundElsewhere, printerConflictMessage, SERIAL_RATES, setReceiptExportSettings, shareReceiptPdf } from "../utils/receiptExport";
import { buildTestReceiptPdf } from "../utils/receiptPdf";
import { p83BluetoothDpi } from "../utils/p83Receipt";
import { RECEIPT_PRINTER_MODES, receiptPrintStyle, systemPrintReceipt, useReceiptPrinter } from "../utils/receiptPrinter";
import { connectLocalPrinter, isPrinterBusy, localTransport, printReceiptJob, unbindPointPrinter } from "../utils/receiptPrintJob";
import { checkPrinterNetwork } from "../utils/printerService";
import { epsonHost } from "../utils/epsonPrint";
import { printerId } from "../utils/receiptStation";
import { pointTestReceipt, TEST_RECEIPT_TITLE } from "../utils/testReceipt";
import Modal from "./Modal";
import ReceiptBody from "./ReceiptBody";
import "./PrinterConnection.css";
import "./PurchaseReceiptDialog.css";

const formatOptions = [
  ["a4", "A4"], ["53", "Рулон 53 мм"], ["58", "Рулон 58 мм"], ["80", "Рулон 80 мм"],
];

function guidance({ systemPrint, station, epson, isUsb, isP83, mode }) {
  if (systemPrint) return isAppleMobile()
    ? "Подключите iPad или iPhone и принтер с AirPrint к одной сети. Выберите принтер и подтвердите печать в системном окне. Для автопечати выберите станцию или Epson ePOS."
    : "Подходит для принтеров, установленных в системе. Устройство и размер бумаги выбираются в окне печати.";
  if (station) return "На Android или компьютере той же точки подключите принтер в Okvion и включите «Принимать чеки с других касс». Оставьте Okvion открытым. Ленту настройте на станции.";
  if (epson) return "Для сетевого принтера с ePOS-Print XML. Подключитесь к одной сети, включите ePOS-Print и настройте доверенный сертификат HTTPS на адрес принтера.";
  if (mode.value === "serial") return "Выберите COM-порт чекового принтера ESC/POS. Скорость должна совпадать с параметрами принтера.";
  if (isUsb) return isP83
    ? "Подключите P83 кабелем передачи данных. Он может отображаться как USB Composite Device."
    : "Подключите принтер ESC/POS кабелем передачи данных. На Android может понадобиться переходник OTG.";
  if (isNativeApp()) return "Сначала выполните сопряжение в настройках Bluetooth на Android. Затем выберите принтер из списка сопряжённых устройств.";
  return "Включите принтер и выберите его в списке Bluetooth. Если канал занят, закройте другие программы печати.";
}

function PrinterToggle({ label, description, checked, onChange, disabled }) {
  return <label className="printer-connection-toggle">
    <span><strong>{label}</strong><small>{description}</small></span>
    <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled}
      onChange={event => onChange(event.target.checked)} />
  </label>;
}

export default function PrinterConnection({ issuance }) {
  const printer = useReceiptPrinter();
  return <PointPrinterConnection key={printer.settings.pointId} printer={printer} issuance={issuance} />;
}

function PointPrinterConnection({ printer, issuance }) {
  const { active, connected, connecting, driver, epson, isP83, isUsb, mode, network, pointName, printerName, settings, station, state, stateLabel, systemPrint } = printer;
  const [systemTest, setSystemTest] = useState(false);
  const [canShare] = useState(canShareReceiptPdf);
  const [feedback, setFeedback] = useState(null);
  const [testing, setTesting] = useState(false);
  const [changing, setChanging] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [detecting, setDetecting] = useState("");
  const [address, setAddress] = useState(settings.epsonHost);
  const [unbinding, setUnbinding] = useState(null);
  const serial = mode.value === "serial";
  const busy = printer.busy || testing || changing || !!detecting;
  const canDetect = printer.supportsUsb || printer.supportsBluetooth;
  const showPicker = choosing || systemPrint || (driver && !serial && !settings.deviceId && !connected);
  const showOptions = !systemPrint && (!driver || connected || settings.deviceId || serial);
  const [cashierStatus, setCashierStatus] = useState(null);
  useEffect(() => {
    // At the till, get only the public status and appearance, including for AirPrint.
    if (issuance !== undefined) return;
    let active = true;
    get("/receipts/status", { cache: "no-store", timeoutMs: 4000 }).then(status => {
      if (active) setCashierStatus(status);
    }).catch(() => { if (active) setCashierStatus({ unavailable: true }); });
    return () => { active = false; };
  }, [issuance]);
  const delivery = issuance === undefined ? cashierStatus : issuance;
  const sample = pointTestReceipt(delivery, pointName);
  const printNote = delivery?.enabled === false
    ? "Выдача чеков в точке выключена. Для автопечати включите выдачу и выберите «Подтверждение покупки»."
    : delivery?.mode === "webhook" ? "В точке выбрана программа для ККТ. Этот принтер не получит чек автоматически."
    : delivery?.mode === "print" ? "После оплаты касса отправит чек на этот принтер и вернётся к заказам."
    : "Автопечать работает в режиме «Подтверждение покупки».";
  const ConnectionIcon = systemPrint ? Printer : station || epson ? Network : isUsb || serial ? Usb : Bluetooth;
  const paperFormat = driver && !isP83 ? String(settings.paperWidth) : settings.format;
  const paperLabel = paperFormat === "a4" ? "A4" : `${paperFormat} мм`;
  const availableFormats = formatOptions.filter(([value]) => systemPrint || station || (isP83
    ? value !== "58" : value === "58" || value === "80"));
  const edited = epson && address !== settings.epsonHost;
  const assigned = Boolean((driver && settings.deviceId) || (epson && settings.epsonHost));
  const ready = connected && !edited && !printer.changedDevice && (!driver || assigned);

  async function changeMode(next) {
    if (isPrinterBusy()) return;
    setChanging(true);
    setFeedback(null);
    try {
      await driver?.disconnect();
      if (settings !== getReceiptExportSettings()) return;
      const format = next.printer === "epson" ? "80" : next.printer === "p83" && settings.format === "58" ? "a4" : settings.format;
      setAddress(settings.epsonHost);
      if (serial && next.printer === "serial") setReceiptExportSettings({ ...settings, baudRate: next.baudRate });
      else setReceiptExportSettings({ ...settings, ...next, format, printerAlias: "", autoPrint: false, stationId: "", deviceId: "", deviceName: "", p83Dpi: 0, p83Compatible: false });
      setChoosing(false);
      await localTransport(next)?.restore();
    } finally { setChanging(false); }
  }

  function changePaper(event) {
    const { value } = event.target;
    if (!driver || isP83) setReceiptExportSettings({ ...settings, format: value });
    else setReceiptExportSettings({ ...settings, paperWidth: Number(value) });
    setFeedback(null);
  }

  function changeAutomation(changes) {
    if (printer.changedDevice) return;
    setReceiptExportSettings({ ...settings, ...changes });
    setFeedback(null);
  }

  function saveAlias(event) {
    const field = event.currentTarget;
    const printerAlias = field.value.trim();
    field.value = printerAlias;
    if (settings !== getReceiptExportSettings() || printerAlias === settings.printerAlias) return;
    setReceiptExportSettings({ ...settings, printerAlias });
  }

  async function unbind() {
    if (unbinding !== settings) return;
    setChanging(true);
    setFeedback(null);
    try {
      await unbindPointPrinter(settings);
      setAddress("");
      setChoosing(false);
      setFeedback({ text: "Принтер отвязан. Автопечать на этой кассе выключена." });
    } catch (failure) {
      setFeedback({ error: failure.message || "Не удалось отвязать принтер." });
    } finally { setChanging(false); setUnbinding(null); }
  }

  function checkNetwork() {
    setFeedback(null);
    if (!epson) return checkPrinterNetwork();
    try {
      const host = epsonHost(address);
      if (printerBoundElsewhere("epson", host)) throw new Error(printerConflictMessage);
      setAddress(host);
      if (host === settings.epsonHost) checkPrinterNetwork();
      else setReceiptExportSettings({ ...settings, epsonHost: host, printerAlias: "", autoPrint: false });
    } catch (error) {
      setFeedback({ error: error.message });
    }
  }

  async function testPrinter() {
    setFeedback(null);
    if (systemPrint) return setSystemTest(true);
    if (!ready) return;
    setTesting(true);
    try {
      const report = await printReceiptJob(settings, { test: true, appearance: sample });
      if (isP83 && !isUsb && report) {
        const seconds = (report.elapsedMs / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 1 });
        const note = report.idleConfirmed ? "Проверьте ленту." : "P83 не подтвердил завершение печати. Проверьте ленту перед повтором.";
        setFeedback({ text: `Пробный чек передан за ${seconds} с. ${note}`, warning: !report.idleConfirmed });
      } else setFeedback({ text: "Пробный чек передан. Проверьте ленту." });
    } catch (failure) {
      setFeedback({ error: failure.message || "Не удалось отправить пробный чек." });
    } finally { setTesting(false); }
  }

  async function exportTest(share) {
    setFeedback(null);
    setTesting(true);
    try {
      const file = await buildTestReceiptPdf(paperFormat, paperLabel, sample);
      if (share) await shareReceiptPdf(file, "okvion-test.pdf");
      else downloadReceiptPdf(file, "okvion-test.pdf");
    } catch (error) {
      setFeedback({ error: error.message || "Не удалось подготовить PDF." });
    } finally { setTesting(false); }
  }

  async function connect(options = {}) {
    setFeedback(null);
    setDetecting(options.detect || "manual");
    try {
      const result = await connectLocalPrinter(settings, options);
      if (!result) return;
      setChoosing(false);
      setFeedback({ text: result.automationCleared
        ? "Принтер изменился. Проверьте пробный чек и включите автоматические функции заново."
        : "Проверьте ширину бумаги и распечатайте пробный чек." });
    } catch (failure) {
      setFeedback({ error: failure.message || "Не удалось подключить принтер." });
    } finally { setDetecting(""); }
  }

  const receiverNote = !settings.stationId ? "Сделайте это устройство станцией печати для своей точки."
    : network.state === "connected" ? "Станция в сети. Оставьте Okvion открытым и экран включённым."
    : network.message || "Проверяем доступность станции…";
  const error = feedback?.error || (!detecting && printer.error);
  const deviceName = epson ? settings.epsonHost : settings.deviceName;
  const paper = <label className="printer-connection-paper">
    {station ? "Бумага для PDF" : "Формат бумаги"}
    <Select value={paperFormat} disabled={busy} onChange={changePaper}>
      {availableFormats.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </Select>
  </label>;

  return <div className="printer-connection">
    <div className="printer-connection-point">
      <MapPin size={16} aria-hidden="true" />
      <span>Точка</span>
      <strong>{pointName}</strong>
    </div>
    {showPicker && canDetect && <section className="printer-connection-quick" aria-label="Быстрое подключение">
      <strong>{assigned || connected ? "Подключить другой принтер" : "Подключить принтер"}</strong>
      <div className="printer-connection-choices">
        {printer.supportsBluetooth && <button type="button" disabled={busy} onClick={() => connect({ detect: "bluetooth" })}>
          <Bluetooth aria-hidden="true" size={22} />
          <span>Bluetooth<small>{detecting === "bluetooth" ? "Подключаем…" : "Без проводов"}</small></span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>}
        {printer.supportsUsb && <button type="button" disabled={busy} onClick={() => connect({ detect: "usb" })}>
          <Usb aria-hidden="true" size={22} />
          <span>USB<small>{detecting === "usb" ? "Подключаем…" : "Через кабель"}</small></span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>}
      </div>
      <p className="printer-connection-note" aria-live="polite">
        {detecting === "usb" ? "Разрешите доступ к принтеру. Проверяем модель и подключение."
          : detecting === "bluetooth" ? "Выберите принтер в списке Bluetooth. Проверяем канал печати."
          : isNativeApp() ? "Для Bluetooth сначала выполните сопряжение в Android. Режим печати касса подберёт сама."
          : "Выберите устройство в списке. Касса запомнит его для этой точки и подключит при следующем входе, если есть доступ."}
      </p>
    </section>}
    {showPicker && !canDetect && <section className="printer-connection-quick" aria-label="Способ подключения">
      <strong>{isAppleMobile() ? "Печать с iPad и iPhone" : "Подключить принтер"}</strong>
      <div className="printer-connection-choices">
        {["browser", "station"].map(value => {
          const option = RECEIPT_PRINTER_MODES.find(item => item.value === value);
          const Icon = value === "browser" ? Printer : Network;
          return <button type="button" key={value} disabled={busy} aria-pressed={mode.value === value}
            onClick={() => mode.value !== value && changeMode(option)}>
            <Icon size={20} aria-hidden="true" />
            <span>{option.label}<small>{value === "browser" ? "Выбор при печати" : "Через другую кассу"}</small></span>
          </button>;
        })}
      </div>
      <p className="printer-connection-note">Прямое подключение по USB и Bluetooth здесь недоступно. Для такого принтера выберите станцию печати на другой кассе.</p>
    </section>}

    {error && <p className="printer-connection-error" role="alert">{error}</p>}
    {(!systemPrint || canDetect) && <div className="printer-connection-device" role="status">
      <span className="printer-connection-icon"><ConnectionIcon size={20} aria-hidden="true" /></span>
      <div>
        <strong>{printerName}</strong>
        {assigned && settings.printerAlias && deviceName !== printerName && <small>{deviceName}</small>}
        <span className="printer-connection-state" data-state={state}>
          {!systemPrint && <i aria-hidden="true" />}
          {systemPrint ? "Выбор принтера при печати" : stateLabel}
        </span>
      </div>
      {systemPrint && <button type="button" className="printer-connection-button printer-system-test" disabled={busy || !delivery} onClick={testPrinter}>
        Пробный чек
      </button>}
      {!systemPrint && (!showPicker || choosing) && <button type="button" className="printer-connection-link"
        disabled={busy} onClick={() => { setChoosing(!choosing); setFeedback(null); }}>
        {choosing ? "Отмена" : "Сменить"}
      </button>}
    </div>}

    {epson && <label className="printer-connection-paper">Адрес принтера
      <input type="text" autoCapitalize="none" autoComplete="off" spellCheck={false} value={address} disabled={busy}
        placeholder="192.168.1.40" onChange={event => { setAddress(event.target.value); setFeedback(null); }}
        onKeyDown={event => { if (event.key === "Enter") checkNetwork(); }} />
    </label>}
    {serial && <label className="printer-connection-paper">Скорость порта, бит/с
      <Select value={settings.baudRate} disabled={busy} onChange={event => changeMode({ ...mode, baudRate: Number(event.target.value) })}>
        {SERIAL_RATES.map(rate => <option key={rate}>{rate}</option>)}
      </Select>
    </label>}
    {(station || epson || serial || systemPrint && !canDetect) && <p className="printer-connection-note">{guidance(printer)}</p>}
    {epson && connected && network.message && <p className="printer-connection-note">{network.message}</p>}
    {feedback?.text && (connected || systemPrint) && <p className="printer-connection-result" data-warning={feedback.warning} role="status">
      {feedback.warning ? <CircleAlert size={16} /> : <Check size={16} />}{feedback.text}
    </p>}

    <div className="printer-connection-actions">
      {(systemPrint && !canDetect || ready) && <button type="button" className="workspace-primary" disabled={busy || !delivery} onClick={testPrinter}>
        <Printer size={16} />{testing ? "Отправляем…" : "Пробный чек"}
      </button>}
      {(station || epson) && <button type="button" className={connected && !edited ? "printer-connection-button" : "workspace-primary"}
        disabled={busy || connecting || (epson && !address.trim())} onClick={checkNetwork}>
        <Network size={16} />{connecting ? "Проверяем…" : edited ? "Сохранить и проверить" : "Проверить связь"}
      </button>}
      {driver && !connected && !settings.bindingConflict && (settings.deviceId || serial || printer.needsPermission) && <button type="button" className="workspace-primary" disabled={busy} onClick={() => connect()}>
        <ConnectionIcon size={16} />{connecting ? "Подключаем…" : serial ? "Выбрать порт" : printer.needsPermission ? "Разрешить принтер" : "Подключить снова"}
      </button>}
      {driver && connected && <button type="button" className="printer-connection-button" disabled={busy}
        onClick={() => { setFeedback(null); setChoosing(false); void driver.disconnect({ pauseReconnect: true }); }}>Отключить</button>}
    </div>

    {assigned ? <div className="printer-connection-fields">
      <label className="printer-connection-paper printer-connection-alias">
        Имя принтера на кассе
        <input key={JSON.stringify([settings.deviceId, settings.epsonHost, settings.printerAlias])}
          defaultValue={settings.printerAlias} onBlur={saveAlias} maxLength={40}
          type="text" autoComplete="off" disabled={busy || edited} placeholder="Например, Бар или Кухня"
          onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />
      </label>
      {paper}
    </div> : showOptions && !station && paper}
    {showOptions && <div className="printer-connection-options">
      <PrinterToggle label="Печатать после оплаты" checked={settings.autoPrint && !printer.changedDevice} disabled={busy || printer.changedDevice || !ready && !settings.autoPrint}
        description={printNote}
        onChange={autoPrint => changeAutomation({ autoPrint })} />
      {driver && <PrinterToggle label="Принимать чеки с других касс" checked={!!settings.stationId && !printer.changedDevice} disabled={busy || printer.changedDevice || !ready && !settings.stationId}
        description={receiverNote} onChange={enabled => changeAutomation({ stationId: enabled ? printerId() : "" })} />}
    </div>}

    {isP83 && !isUsb && <details className="printer-connection-help">
      <summary>Печать P83 по Bluetooth</summary>
      <div className="printer-connection-manual">
        <label className="printer-connection-paper">
          Разрешение принтера
          <Select value={settings.p83Dpi} disabled={busy} onChange={event => {
            setReceiptExportSettings({ ...settings, p83Dpi: Number(event.target.value) });
            setFeedback(null);
          }}>
            <option value="0">Авто · {p83BluetoothDpi(active.deviceName || settings.deviceName)} dpi</option>
            <option value="203">203 dpi</option>
            <option value="300">300 dpi</option>
          </Select>
        </label>
        <p className="printer-connection-note">Если текст смещён или обрезается, выберите разрешение, указанное на принтере.</p>
        <PrinterToggle label="Режим совместимости" checked={settings.p83Compatible} disabled={busy}
          description="Если пропадают строки, попробуйте передачу меньшими порциями. Печать может занять больше времени."
          onChange={p83Compatible => { setReceiptExportSettings({ ...settings, p83Compatible }); setFeedback(null); }} />
      </div>
    </details>}
    <details className="printer-connection-help" onToggle={event => { if (!event.currentTarget.open) setUnbinding(null); }}>
      <summary>Другие способы</summary>
      <div className="printer-connection-manual">
        <div className="printer-connection-fields">
          <label className="printer-connection-paper">
            Режим печати
            <Select value={mode.value} disabled={busy} onChange={event => changeMode(RECEIPT_PRINTER_MODES.find(m => m.value === event.target.value))}>
              {RECEIPT_PRINTER_MODES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </label>
          {(systemPrint || station) && paper}
        </div>
        {!epson && !station && !serial && (canDetect || !systemPrint) && <p className="printer-connection-note">{guidance(printer)}</p>}
        {driver && <button type="button" className="printer-connection-button" disabled={busy} onClick={() => connect({ chooseDevice: true })}>
          <ConnectionIcon size={16} />{serial ? "Выбрать другой порт" : "Подключить вручную"}
        </button>}
        {driver && !isP83 && <>
          {settings.paperWidth === 80 && <PrinterToggle label="Узкая печатающая головка" checked={settings.compact80} disabled={busy}
            description="512 точек вместо 576. Включите, если на ленте 80 мм обрезаются суммы справа."
            onChange={compact80 => setReceiptExportSettings({ ...settings, compact80 })} />}
          <PrinterToggle label="Автоотрез ленты" checked={settings.cutPaper} disabled={busy}
            description="Только для принтеров с автоматическим ножом. Проверьте пробным чеком."
            onChange={cutPaper => setReceiptExportSettings({ ...settings, cutPaper })} />
        </>}
        {assigned && (unbinding === settings ? <div className="printer-connection-unbind" role="group" aria-label="Подтверждение отвязки">
          <strong>Отвязать «{printerName}» от точки «{pointName}»?</strong>
          <p className="printer-connection-note">На этой кассе отключатся автопечать и приём чеков. Для печати снова понадобится выбрать принтер.</p>
          <div className="printer-connection-actions">
            <button type="button" className="printer-connection-button" onClick={() => setUnbinding(null)} disabled={busy}>Отмена</button>
            <button type="button" className="printer-connection-button printer-unbind-action" onClick={unbind} disabled={busy}>Отвязать принтер</button>
          </div>
        </div> : <button type="button" className="printer-connection-button printer-unbind-action" disabled={busy}
          onClick={() => setUnbinding(settings)}><Unlink size={16} aria-hidden="true" />Отвязать от точки</button>)}
      </div>
    </details>
    <details className="printer-connection-help">
      <summary>Принтера нет в списке</summary>
      <ul className="printer-connection-note">
        <li>Для USB нужен кабель с передачей данных. На телефоне может понадобиться переходник OTG. Xprinter P83 иногда отображается как USB Composite Device.</li>
        <li>{isNativeApp() ? "Выполните сопряжение в настройках Bluetooth Android. Для Xprinter P83 используйте USB."
          : "Включите Bluetooth и закройте другие программы печати. Для Bluetooth Classic используйте приложение Okvion для Android."}</li>
        <li>Если касса не узнала модель, в разделе «Другие способы» выберите режим по инструкции принтера, системную печать или станцию печати.</li>
        <li>После выдачи разрешения Okvion восстанавливает подключение, если устройство позволяет. «Отключить» останавливает автоподключение до ручного выбора.</li>
      </ul>
    </details>
    {delivery?.unavailable && <p className="printer-connection-note">Не удалось загрузить оформление. В локальном пробном чеке будет название точки.</p>}
    {systemTest && createPortal(<>
      <Modal title={TEST_RECEIPT_TITLE} legacyLight={false} zIndex={76} onClose={() => setSystemTest(false)}
        footer={<div className="printer-connection-actions">
          <button type="button" className="workspace-primary" disabled={testing} onClick={event => systemPrintReceipt(sample, settings, event.currentTarget)}><Printer size={16} />{isAppleMobile() ? "Печать через AirPrint" : "Открыть меню печати"}</button>
          {canShare && <button type="button" className="printer-connection-button" disabled={testing} onClick={() => exportTest(true)}><Share size={16} />Открыть в приложении</button>}
          <button type="button" className="printer-connection-button" disabled={testing} onClick={() => exportTest(false)}><Download size={16} />Скачать PDF</button>
        </div>}>
        {feedback?.error && <p className="printer-connection-error" role="alert">{feedback.error}</p>}
        <ReceiptBody receipt={sample} testPaperLabel={paperLabel} />
        <p className="printer-connection-note">Выберите принтер и формат бумаги в системном окне. Если принтера нет в списке, откройте PDF в приложении производителя.</p>
      </Modal>
      <div className="purchase-receipt-print" style={receiptPrintStyle(settings.format)} aria-hidden="true">
        <ReceiptBody receipt={sample} testPaperLabel={paperLabel} />
      </div>
    </>, document.body)}
  </div>;
}
