import { workspaceAccountId } from "../api.js";
import { getReceiptExportSettings, setReceiptExportSettings } from "./receiptExport.js";
import { encodeBluetoothPrinterTest, encodeBluetoothReceipt } from "./receiptRaster.js";
import { encodeP83PrinterTest, encodeP83UsbPrinterTest, encodeP83Receipt, encodeP83UsbReceipt } from "./p83Receipt.js";
import { connectAutoUsbPrinter, connectP83UsbPrinter, disconnectP83UsbPrinter, getP83UsbPrinterSnapshot, restoreP83UsbPrinter, sendP83UsbPrinterData } from "./p83UsbPrinter.js";
import { connectAutoBluetoothPrinter, connectBluetoothPrinter, disconnectBluetoothPrinter, getBluetoothPrinterSnapshot, restoreBluetoothPrinter, sendBluetoothPrinterData } from "./bluetoothPrinter.js";
import { connectSerialPrinter, disconnectSerialPrinter, getSerialPrinterSnapshot, restoreSerialPrinter, sendSerialPrinterData } from "./serialPrinter.js";
import { epsonCommands, requestEpson } from "./epsonPrint.js";
import { printAtStation } from "./receiptStation.js";
import { paperDefaults } from "./printerModel.js";

export function localTransport({ printer, transport, p83Compatible }) {
  if (printer === "serial") return {
    method: "COM", snapshot: getSerialPrinterSnapshot, restore: restoreSerialPrinter,
    connect: connectSerialPrinter, disconnect: disconnectSerialPrinter, send: sendSerialPrinterData,
  };
  if (printer === "usb-escpos" || (printer === "p83" && transport === "usb")) return {
    method: "USB", snapshot: getP83UsbPrinterSnapshot, restore: restoreP83UsbPrinter,
    connect: options => connectP83UsbPrinter(printer, options),
    disconnect: options => disconnectP83UsbPrinter({ ...options, model: printer }),
    send: data => sendP83UsbPrinterData(data, printer),
  };
  if (printer === "system" || printer === "p83") return {
    method: "Bluetooth", snapshot: getBluetoothPrinterSnapshot, restore: restoreBluetoothPrinter,
    connect: options => connectBluetoothPrinter(printer, options), disconnect: disconnectBluetoothPrinter,
    send: data => sendBluetoothPrinterData(data, printer, { p83Compatible }),
  };
}

export function samePrinter(settings, active) {
  return active.status === "connected" && active.model === settings.printer &&
    !!settings.deviceId && active.deviceId === settings.deviceId;
}

function encodeLocal(settings, name, receipt, test) {
  if (settings.printer !== "p83") {
    return test ? encodeBluetoothPrinterTest(settings.paperWidth, settings) : encodeBluetoothReceipt(receipt, settings.paperWidth, settings);
  }
  if (settings.transport === "usb") {
    return test ? encodeP83UsbPrinterTest(settings.format, name) : encodeP83UsbReceipt(receipt, settings.format, name);
  }
  return test ? encodeP83PrinterTest(settings.format, name, settings.p83Dpi)
    : encodeP83Receipt(receipt, settings.format, name, settings.p83Dpi);
}

let busy = false;
export function isPrinterBusy() { return busy; }

const detectors = {
  usb: { connect: connectAutoUsbPrinter, snapshot: getP83UsbPrinterSnapshot, profiles: ["usb-escpos", "p83"] },
  bluetooth: { connect: connectAutoBluetoothPrinter, snapshot: getBluetoothPrinterSnapshot, profiles: ["system", "p83"] },
};

// Keep the active destination until selection succeeds. Call the chooser before the first
// await so the browser still sees the cashier's tap. Discovery must never send a print job.
export async function connectLocalPrinter(settings, { detect, chooseDevice = false } = {}) {
  if (busy) throw new Error("Принтер занят. Дождитесь окончания операции.");
  if (settings !== getReceiptExportSettings()) throw new Error("Откройте настройки принтера заново.");
  const previous = localTransport(settings);
  const driver = detect ? detectors[detect] : previous;
  if (!driver?.snapshot?.().supported) throw new Error("Этот способ подключения недоступен на устройстве.");
  busy = true;
  try {
    const connected = await driver.connect({ chooseDevice });
    const active = driver.snapshot();
    if (!connected) {
      if (active.error) throw new Error(active.error);
      return null;
    }
    if (active.status !== "connected" || (detect ? !driver.profiles.includes(active.model) : active.model !== settings.printer)) {
      throw new Error("Принтер не подтвердил подключение. Выберите его заново.");
    }
    const transport = detect || settings.transport;
    const current = getReceiptExportSettings();
    if (settings !== current) {
      // The chooser may outlive its workspace. Never leave a newly selected
      // printer available for an unrelated till's next manual receipt.
      if (!samePrinter(current, active)) await localTransport({ printer: active.model, transport }).disconnect();
      throw new Error("Настройки кассы изменились. Проверьте выбранный принтер.");
    }
    const same = previous?.snapshot === driver.snapshot && samePrinter(settings, active);
    const automationCleared = !same && Boolean(settings.autoPrint || settings.stationId);
    setReceiptExportSettings({
      ...settings, printer: active.model, transport, deviceId: active.deviceId, deviceName: active.deviceName,
      ...(!same && { autoPrint: false, stationId: "", cutPaper: false, compact80: false, p83Dpi: 0, p83Compatible: false }),
      ...(detect && !same && paperDefaults(settings, active.model, active.deviceName)),
    });
    if (previous && previous.snapshot !== driver.snapshot) await previous.disconnect();
    return { automationCleared };
  } finally {
    busy = false;
  }
}

export async function printReceiptJob(settings, { receipt, test = false, automatic = false, incoming = false }) {
  if (busy) throw new Error("Принтер занят. Дождитесь окончания передачи.");
  if (settings !== getReceiptExportSettings()) throw new Error("Настройки принтера изменились. Проверьте подключение.");
  if (!test && !receipt?.saleId) throw new Error("Покупка не найдена.");
  busy = true;
  try {
    if (settings.printer === "station") {
      await printAtStation({ saleId: receipt?.saleId, test, automatic });
    } else if (settings.printer === "epson") {
      const commands = epsonCommands(receipt, settings.format, test);
      try {
        await requestEpson(settings.epsonHost, commands);
      } catch (error) {
        throw new Error(`${error.message} Проверьте ленту перед повтором.`, { cause: error });
      }
    } else {
      const driver = localTransport(settings);
      if (!driver) throw new Error("Выберите способ печати.");
      if (!incoming && driver.snapshot().status !== "connected") {
        if (automatic) await driver.restore();
        else await driver.connect();
      }
      const active = driver.snapshot();
      if (settings !== getReceiptExportSettings() || active.status !== "connected" || active.model !== settings.printer) {
        throw new Error(active.error || "Проверьте подключение принтера и повторите печать вручную.");
      }
      if ((automatic || incoming) && !samePrinter(settings, active)) {
        throw new Error("Принтер изменился. Проверьте устройство и включите автоматическую печать заново.");
      }
      return await driver.send(encodeLocal(settings, active.deviceName, receipt, test));
    }
  } finally {
    busy = false;
  }
}

// React may re-mount a paid receipt. Never send the same automatic job twice or
// turn a failed/ambiguous transfer into a new one when the connection recovers.
const automaticJobs = new Map();
export function shouldAutoPrint(settings, receipt) {
  return settings.autoPrint && !!receipt?.saleId && !receipt.manualOnly && receipt.delivery === "print";
}

export function printPaidReceipt(settings, receipt) {
  if (!shouldAutoPrint(settings, receipt)) return null;
  const key = `${workspaceAccountId()}-${receipt.saleId}`;
  if (!automaticJobs.has(key)) {
    automaticJobs.set(key, printReceiptJob(settings, { receipt, automatic: true }));
    if (automaticJobs.size > 64) automaticJobs.delete(automaticJobs.keys().next().value);
  }
  return automaticJobs.get(key);
}
