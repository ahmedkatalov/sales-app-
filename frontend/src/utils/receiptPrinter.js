import { getBluetoothPrinterRestoreState, useBluetoothPrinter } from "./bluetoothPrinter.js";
import { useP83UsbPrinter } from "./p83UsbPrinter.js";
import { useSerialPrinter } from "./serialPrinter.js";
import { getReceiptExportSettings, isAppleMobile, printerConflictMessage, printerPointName, useReceiptPrinterSettings } from "./receiptExport.js";
import { prepareTitleFont } from "./receiptAppearance.js";
import { localTransport, samePrinter } from "./receiptPrintJob.js";
import { usePrinterNetwork } from "./printerService.js";
import { isNativeApp } from "./nativeTools.js";

const native = isNativeApp();
export const systemPrinterLabel = isAppleMobile() ? "AirPrint" : "Системная печать";
export const RECEIPT_PRINTER_MODES = [
  { value: "browser", label: systemPrinterLabel, printer: "browser" },
  { value: "station", label: "Станция печати", printer: "station" },
  !native && { value: "epson", label: "Epson ePOS · сеть", printer: "epson" },
  (native || navigator.usb?.requestDevice) && { value: "usb-escpos", label: "ESC/POS · USB", printer: "usb-escpos", transport: "usb" },
  (native || navigator.bluetooth?.requestDevice) && { value: native ? "classic-escpos" : "ble-escpos", label: native ? "ESC/POS · Bluetooth Classic" : "ESC/POS · Bluetooth LE", printer: "system", transport: "bluetooth" },
  !native && navigator.serial?.requestPort && { value: "serial", label: "ESC/POS · COM-порт", printer: "serial" },
  !native && navigator.bluetooth?.requestDevice && { value: "p83-bluetooth", label: "Xprinter P83 · Bluetooth", printer: "p83", transport: "bluetooth" },
  (native || navigator.usb?.requestDevice) && { value: "p83-usb", label: "Xprinter P83 · USB", printer: "p83", transport: "usb" },
].filter(Boolean);

export function useReceiptPrinter() {
  const settings = useReceiptPrinterSettings();
  const bluetooth = useBluetoothPrinter();
  const usb = useP83UsbPrinter();
  const serial = useSerialPrinter();
  const network = usePrinterNetwork(settings);
  const mode = RECEIPT_PRINTER_MODES.find(({ printer, transport }) =>
    settings.printer === printer && (printer !== "p83" || settings.transport === transport)
  ) ?? RECEIPT_PRINTER_MODES[0];
  const systemPrint = mode.value === "browser";
  const isP83 = mode.printer === "p83";
  const isUsb = mode.transport === "usb";
  const station = mode.printer === "station";
  const epson = mode.printer === "epson";
  const driver = localTransport(settings);
  const active = !driver ? { status: network.state, deviceName: epson ? settings.epsonHost : "" }
    : isUsb ? usb : mode.printer === "serial" ? serial : bluetooth;
  const changedDevice = !!(settings.bindingConflict || (driver && active.status === "connected" && !samePrinter(settings, active)));
  const connected = !systemPrint && !changedDevice && active.status === "connected";
  const pointName = printerPointName();
  const printerName = systemPrint ? systemPrinterLabel : station ? network.printerName || mode.label : settings.printerAlias ||
    (epson ? settings.epsonHost : driver && (settings.deviceName || (connected && active.deviceName))) || mode.label;
  const connecting = !systemPrint && active.status === "connecting";
  const needsPermission = driver && (active.reconnect?.status === "permission-denied" ||
    (driver.method === "Bluetooth" && getBluetoothPrinterRestoreState(mode.printer).needsPermission));
  const error = settings.bindingConflict ? printerConflictMessage
    : changedDevice ? "Подключён другой принтер. Печать заблокирована до подключения принтера этой точки."
    : active.reconnect?.status === "ambiguous" ? "Найдено несколько одинаковых принтеров. Выберите нужный вручную."
    : driver ? !connected && active.error : network.state === "error" && network.message;

  let state = "disconnected";
  let stateLabel = "Не подключён";
  if (systemPrint) {
    state = "system";
    stateLabel = systemPrinterLabel;
  } else if (error) {
    state = "error";
    stateLabel = station ? "Станция недоступна" : "Проверьте принтер";
  } else if (connected) {
    state = active.printing ? "printing" : "connected";
    stateLabel = active.printing ? active.progress || "Передаём чек…" : station ? "Станция в сети" : epson ? "Epson в сети" : `Подключён по ${driver.method}`;
  } else if (connecting) {
    state = "connecting";
    stateLabel = "Подключаем…";
  } else if (epson) {
    stateLabel = "Настроить Epson";
  }

  return {
    settings, mode, pointName, printerName, systemPrint, isP83, isUsb, station, epson, driver, active, connected, connecting, needsPermission,
    state, stateLabel, error, network, changedDevice,
    supportsUsb: usb.supported, supportsBluetooth: bluetooth.supported,
    busy: [bluetooth, usb, serial].some(device => device.printing || device.status === "connecting"),
  };
}

const printWidths = { a4: "74mm", 53: "45mm", 58: "50mm", 80: "72mm" };
export function receiptPrintStyle(format) {
  return { "--receipt-print-width": printWidths[format] || printWidths.a4 };
}

export async function systemPrintReceipt(receipt, settings, button) {
  await prepareTitleFont(receipt);
  if (button.isConnected && settings === getReceiptExportSettings()) window.print();
}
