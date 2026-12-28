import { isNativeApp, saveNative } from "./nativeTools.js";
import { useSyncExternalStore } from "react";
import { workspaceAccountId } from "../api.js";

const SETTINGS_KEY = "okvion_receipt_export";
const DEFAULT_SETTINGS = { printer: "browser", format: "a4", transport: "bluetooth" };
const printerModels = ["browser", "system", "usb-escpos", "p83", "station", "epson", "serial"];
export const SERIAL_RATES = [9600, 19200, 38400, 57600, 115200];
const settingsListeners = new Set();
let scope = workspaceAccountId();
let sessionSettings = readSettings();

export function isAppleMobile(device = globalThis.navigator) {
  return /iPad|iPhone|iPod/.test(device?.userAgent) ||
    (device?.maxTouchPoints > 1 && (device.platform === "MacIntel" || /Macintosh/.test(device.userAgent)));
}

function storageKey() {
  return scope ? SETTINGS_KEY + "." + scope : SETTINGS_KEY;
}

function legacyWidth() {
  try { return localStorage.getItem("okvion_receipt_paper_width") === "80" ? 80 : 58; }
  catch { return 58; }
}

function normalize(saved) {
  let printer = printerModels.includes(saved?.printer) ? saved.printer : "browser";
  const transport = saved?.transport === "usb" ? "usb" : "bluetooth";
  const usb = printer === "usb-escpos" || (printer === "p83" && transport === "usb");
  const bluetooth = printer === "system" || (printer === "p83" && !usb);
  if (printer === "serial" && (isNativeApp() || !globalThis.navigator?.serial?.requestPort)) printer = "browser";
  if (isNativeApp() ? printer === "epson" || (printer === "p83" && bluetooth)
    : (usb && !globalThis.navigator?.usb?.requestDevice) || (bluetooth && !globalThis.navigator?.bluetooth?.requestDevice)) {
    printer = "browser";
  }
  return {
    printer, transport,
    format: ["a4", "53", "58", "80"].includes(saved?.format) && !(printer === "p83" && saved.format === "58")
      ? saved.format : "a4",
    epsonHost: typeof saved?.epsonHost === "string" ? saved.epsonHost : "",
    baudRate: SERIAL_RATES.includes(saved?.baudRate) ? saved.baudRate : 9600,
    paperWidth: [58, 80].includes(saved?.paperWidth) ? saved.paperWidth : legacyWidth(),
    compact80: saved?.compact80 === true,
    p83Dpi: [203, 300].includes(saved?.p83Dpi) ? saved.p83Dpi : 0,
    p83Compatible: saved?.p83Compatible === true,
    cutPaper: saved?.cutPaper === true,
    deviceId: typeof saved?.deviceId === "string" ? saved.deviceId : "",
    deviceName: typeof saved?.deviceName === "string" ? saved.deviceName : "",
    autoPrint: printer !== "browser" && saved?.autoPrint === true,
    stationId: printer !== "browser" && (usb || bluetooth || printer === "serial") && typeof saved?.stationId === "string" ? saved.stationId : "",
  };
}

function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey()));
    if (saved || !scope) return normalize(saved);
    // Migrate only the old manual, device-local preferences to a new point.
    const legacy = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    if (legacy && !["station", "epson"].includes(legacy.printer)) {
      return normalize({ printer: legacy.printer, transport: legacy.transport, format: legacy.format });
    }
  } catch {
    // Storage can be disabled on managed tablets.
  }
  return normalize(DEFAULT_SETTINGS);
}

export function getReceiptExportSettings() {
  const point = workspaceAccountId();
  if (point !== scope) {
    scope = point;
    sessionSettings = readSettings();
  }
  return sessionSettings;
}

function subscribeToReceiptSettings(listener) {
  settingsListeners.add(listener);
  return () => settingsListeners.delete(listener);
}

export function useReceiptPrinterSettings() {
  return useSyncExternalStore(subscribeToReceiptSettings, getReceiptExportSettings, getReceiptExportSettings);
}

export function setReceiptExportSettings(settings) {
  scope = workspaceAccountId();
  sessionSettings = normalize(settings);
  try { localStorage.setItem(storageKey(), JSON.stringify(sessionSettings)); }
  catch { /* The preference still applies in this tab. */ }
  for (const listener of settingsListeners) listener();
}

export function downloadReceiptPdf(blob, filename) {
  if (isNativeApp()) return saveNative(blob, filename);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

// The operator chooses a target in the OS share sheet. Some printer apps
// accept PDF files even when the printer is absent from the system print menu.
export function canShareReceiptPdf() {
  if (isNativeApp() || !globalThis.navigator?.share || !navigator.canShare) return false;
  try { return navigator.canShare({ files: [new File(["%PDF-"], "receipt.pdf", { type: "application/pdf" })] }); }
  catch { return false; }
}

export async function shareReceiptPdf(blob, filename) {
  const files = [new File([blob], filename, { type: "application/pdf" })];
  try {
    await navigator.share({ files });
  } catch (error) {
    if (error.name !== "AbortError") {
      throw new Error("Не удалось открыть список приложений. Скачайте PDF и откройте его в приложении принтера.", { cause: error });
    }
  }
}
