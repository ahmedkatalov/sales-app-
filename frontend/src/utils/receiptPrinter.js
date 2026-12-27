import {
  connectBluetoothPrinter, disconnectBluetoothPrinter, getBluetoothPrinterRestoreState, getBluetoothPrinterSnapshot,
  sendBluetoothPrinterData, useBluetoothPrinter,
} from "./bluetoothPrinter";
import {
  connectP83UsbPrinter, disconnectP83UsbPrinter, getP83UsbPrinterSnapshot, sendP83UsbPrinterData, useP83UsbPrinter,
} from "./p83UsbPrinter";
import { useReceiptPrinterSettings } from "./receiptExport";
import { isNativeApp } from "./nativeTools.js";

const nativeApp = isNativeApp();
export const RECEIPT_PRINTER_MODES = [
  { value: "browser", label: "Системная печать", printer: "browser", transport: "bluetooth" },
  { value: nativeApp ? "classic-escpos" : "ble-escpos", label: nativeApp ? "ESC/POS · Bluetooth Classic" : "ESC/POS · Bluetooth LE", printer: "system", transport: "bluetooth" },
  { value: "usb-escpos", label: "ESC/POS · USB", printer: "usb-escpos", transport: "usb" },
  { value: "p83-bluetooth", label: "Xprinter P83 · Bluetooth", printer: "p83", transport: "bluetooth" },
  { value: "p83-usb", label: "Xprinter P83 · USB", printer: "p83", transport: "usb" },
].filter(mode => !nativeApp || mode.value !== "p83-bluetooth");

export function useReceiptPrinter() {
  const settings = useReceiptPrinterSettings();
  const bluetooth = useBluetoothPrinter();
  const usb = useP83UsbPrinter();
  const mode = RECEIPT_PRINTER_MODES.find(({ printer, transport }) =>
    settings.printer === printer && (printer !== "p83" || settings.transport === transport)
  ) ?? RECEIPT_PRINTER_MODES[0];
  const systemPrint = mode.value === "browser";
  const isP83 = mode.printer === "p83";
  const isUsb = mode.transport === "usb";
  const active = isUsb ? usb : bluetooth;
  const method = isUsb ? "USB" : "Bluetooth";
  const connected = !systemPrint && active.status === "connected" && active.model === mode.printer;
  const connecting = !systemPrint && active.status === "connecting";
  const needsPermission = !systemPrint && (isUsb
    ? active.reconnect?.model === mode.printer && active.reconnect.status === "permission-denied"
    : getBluetoothPrinterRestoreState(mode.printer).needsPermission);

  let state = "disconnected";
  let stateLabel = "Не подключён";
  if (systemPrint) {
    state = "system";
    stateLabel = "Системная печать";
  } else if (connected) {
    state = active.printing ? "printing" : "connected";
    stateLabel = active.printing ? "Передаём чек…" : `Подключён по ${method}`;
  } else if (connecting) {
    state = "connecting";
    stateLabel = "Подключаем…";
  } else if (!active.supported || active.error) {
    state = "error";
    stateLabel = active.supported ? "Проверьте подключение" : `${method} недоступен`;
  }

  return {
    settings, mode, systemPrint, isP83, isUsb, method, active, connected, connecting, needsPermission, state, stateLabel,
    busy: bluetooth.printing || usb.printing || bluetooth.status === "connecting" || usb.status === "connecting",
    getSnapshot: isUsb ? getP83UsbPrinterSnapshot : getBluetoothPrinterSnapshot,
    connect: (options) => isUsb ? connectP83UsbPrinter(mode.printer, options) : connectBluetoothPrinter(mode.printer, options),
    disconnect: () => isUsb
      ? disconnectP83UsbPrinter({ pauseReconnect: true, model: mode.printer })
      : disconnectBluetoothPrinter({ pauseReconnect: true }),
    send: (bytes) => isUsb ? sendP83UsbPrinterData(bytes, mode.printer) : sendBluetoothPrinterData(bytes, mode.printer),
  };
}

const printWidths = { a4: "74mm", 53: "45mm", 58: "50mm", 80: "72mm" };

export function receiptPrintStyle(format) {
  return { "--receipt-print-width": printWidths[format] || printWidths.a4 };
}
