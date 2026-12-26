import { restoreBluetoothPrinter } from "./bluetoothPrinter.js";
import { restoreP83UsbPrinter } from "./p83UsbPrinter.js";
import { getReceiptExportSettings } from "./receiptExport.js";

const retryDelays = [800, 2300, 5000, 9000];

function restoreSelectedPrinter() {
  if (document.hidden) return;
  const { printer, transport } = getReceiptExportSettings();
  if (printer === "usb-escpos" || (printer === "p83" && transport === "usb")) {
    void restoreP83UsbPrinter();
  } else if (printer === "system" || printer === "p83") {
    void restoreBluetoothPrinter();
  }
}

export function watchCashRegisterPrinter() {
  let timers = [];
  let lastStart = -Infinity;

  function clearRetries() {
    for (const timer of timers) window.clearTimeout(timer);
    timers = [];
  }

  function start() {
    if (document.hidden) {
      clearRetries();
      lastStart = -Infinity;
      return;
    }
    const now = performance.now();
    if (now - lastStart < 250) return;
    lastStart = now;
    clearRetries();
    restoreSelectedPrinter();
    // USB enumeration and Bluetooth adapters can become available after the register opens.
    timers = retryDelays.map(delay => window.setTimeout(restoreSelectedPrinter, delay));
  }

  window.addEventListener("pageshow", start);
  window.addEventListener("focus", start);
  document.addEventListener("visibilitychange", start);
  start();

  return () => {
    clearRetries();
    window.removeEventListener("pageshow", start);
    window.removeEventListener("focus", start);
    document.removeEventListener("visibilitychange", start);
  };
}
