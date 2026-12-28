import { getReceiptExportSettings } from "./receiptExport.js";
import { localTransport } from "./receiptPrintJob.js";

// Start quickly after opening the till, then keep checking while it is visible.
// A powered-off BLE peripheral may come back without a browser event.
const retryDelays = [800, 1500, 2700, 4000, 8000, 15000];

export function watchCashRegisterPrinter() {
  let timer;
  let generation = 0;
  let lastStart = -Infinity;

  function stop() {
    generation++;
    window.clearTimeout(timer);
    lastStart = -Infinity;
  }

  async function check(token, attempt) {
    if (token !== generation || document.hidden) return;
    window.clearTimeout(timer);
    const driver = localTransport(getReceiptExportSettings());
    if (!driver?.snapshot().supported) return;
    // Drivers reuse an open connection. Never send or replay a job here.
    const connected = await driver.restore();
    if (token !== generation || document.hidden) return;
    const delay = connected ? retryDelays.at(-1) : retryDelays[Math.min(attempt, retryDelays.length - 1)];
    timer = window.setTimeout(() => check(token, connected ? 0 : attempt + 1), delay);
  }

  function start() {
    if (document.hidden) return stop();
    const now = performance.now();
    if (now - lastStart < 250) return;
    stop();
    lastStart = now;
    void check(generation, 0);
  }

  window.addEventListener("pagehide", stop);
  window.addEventListener("pageshow", start);
  window.addEventListener("focus", start);
  document.addEventListener("visibilitychange", start);
  start();

  return () => {
    stop();
    window.removeEventListener("pagehide", stop);
    window.removeEventListener("pageshow", start);
    window.removeEventListener("focus", start);
    document.removeEventListener("visibilitychange", start);
  };
}
