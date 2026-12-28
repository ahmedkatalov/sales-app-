import { useEffect, useSyncExternalStore } from "react";
import { getSession, workspaceAccountId } from "../api.js";
import { getReceiptExportSettings, useReceiptPrinterSettings } from "./receiptExport.js";
import { watchCashRegisterPrinter } from "./receiptPrinterStartup.js";
import { setSerialAutoReconnect } from "./serialPrinter.js";
import { setP83UsbAutoReconnect } from "./p83UsbPrinter.js";
import { setBluetoothPrinterAutoReconnect } from "./bluetoothPrinter.js";
import { isPrinterBusy, localTransport, printReceiptJob, samePrinter } from "./receiptPrintJob.js";
import { pollStation, releaseStation, stationHeartbeat, stationOnline } from "./receiptStation.js";
import { requestEpson } from "./epsonPrint.js";

const listeners = new Set();
const waiting = { state: "connecting", message: "" };
let current = waiting;
let refresh;
function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function notify(settings, state, message = "") {
  if (current.settings === settings && current.state === state && current.message === message) return;
  current = { settings, state, message };
  for (const fn of listeners) fn();
}

export function usePrinterNetwork(settings) {
  const snapshot = useSyncExternalStore(subscribe, () => current);
  return snapshot.settings === settings ? snapshot : waiting;
}

export function checkPrinterNetwork() { refresh?.(); }

function watchPrinterNetwork(settings) {
  const { stationId, printer, epsonHost } = settings;
  const point = workspaceAccountId();
  const driver = localTransport(settings);
  const isCurrent = () => !stopped && getReceiptExportSettings() === settings && !!getSession();
  const canPrint = () => isCurrent() && !document.hidden && !isPrinterBusy() && samePrinter(settings, driver.snapshot()) && !driver.snapshot().printing;
  let timer, wakeLock, heartbeat;
  let running = false, stopped = false, receiving = false;

  async function keepAwake() {
    if (!navigator.wakeLock || wakeLock && !wakeLock.released) return;
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (isCurrent() && receiving) wakeLock = lock;
      else void lock.release();
    } catch { /* Screen lock preferences can block this request. */ }
  }

  function pause() {
    clearTimeout(timer);
    clearInterval(heartbeat);
    heartbeat = null;
    const sameStation = getReceiptExportSettings().stationId === stationId;
    if (receiving && (!stopped || !sameStation) && workspaceAccountId() === point && getSession()) void releaseStation(stationId);
    receiving = false;
    void wakeLock?.release().catch(() => {});
    wakeLock = null;
  }

  // At low baud rates a single write job may take longer than the station lease.
  // Keep the receiver present without claiming a second job while the first prints.
  function keepLease() {
    if (heartbeat) return;
    heartbeat = setInterval(() => {
      if (isCurrent() && receiving && isPrinterBusy() && !document.hidden && samePrinter(settings, driver.snapshot())) {
        void stationHeartbeat(stationId).catch(error => {
          if (isCurrent()) notify(settings, "error", error.message);
        });
      }
    }, 4500);
  }

  async function poll() {
    clearTimeout(timer);
    if (!isCurrent() || document.hidden) { pause(); return; }
    if (running) return;
    running = true;
    let delay = stationId ? 2000 : printer === "station" ? 6000 : 15000;
    try {
      if (isPrinterBusy()) { delay = 750; return; }
      let message;
      if (stationId) {
        if (!canPrint()) {
          pause();
          notify(settings, "error", "Проверьте выбранный принтер станции.");
          return;
        }
        receiving = true;
        keepLease();
        await pollStation(stationId, canPrint, job => printReceiptJob(settings, { ...job, incoming: true }));
        if (isCurrent() && receiving) void keepAwake();
      } else if (printer === "station") {
        await stationOnline();
      } else {
        if (!epsonHost) { notify(settings, "disconnected"); return; }
        message = await requestEpson(epsonHost);
      }
      if (isCurrent()) notify(settings, "connected", message);
    } catch (error) {
      if (isCurrent()) notify(settings, "error", error.message);
      delay = error.status === 409 ? 10000 : 4500;
    } finally {
      running = false;
      if (isCurrent() && !document.hidden) timer = setTimeout(poll, delay);
    }
  }

  const check = () => {
    if (!document.hidden && !running) notify(settings, "connecting");
    void poll();
  };
  refresh = check;
  document.addEventListener("visibilitychange", check);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", check);
  window.addEventListener("online", check);
  // Allow an immediate React cleanup to cancel registration before claiming a job.
  queueMicrotask(() => { if (!stopped) check(); });
  return () => {
    stopped = true;
    refresh = undefined;
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("pagehide", pause);
    window.removeEventListener("pageshow", check);
    window.removeEventListener("online", check);
    pause();
  };
}

export function usePrinterService(loggedIn, watchLocal) {
  const settings = useReceiptPrinterSettings();
  useEffect(() => {
    setP83UsbAutoReconnect(loggedIn);
    setBluetoothPrinterAutoReconnect(loggedIn);
    setSerialAutoReconnect(loggedIn);
  }, [loggedIn]);
  useEffect(() => {
    if (!loggedIn) return;
    const local = localTransport(settings);
    if (local && (watchLocal || settings.stationId || settings.autoPrint)) {
      return watchCashRegisterPrinter();
    }
  }, [loggedIn, watchLocal, settings]);
  useEffect(() => {
    if (loggedIn && (settings.stationId || ["station", "epson"].includes(settings.printer))) {
      return watchPrinterNetwork(settings);
    }
  }, [loggedIn, settings]);
}
