import { isNativeApp, saveNative } from "./nativeTools.js";
import { useSyncExternalStore } from "react";
import { getCurrentWorkspace, getSession, workspaceAccountId } from "../api.js";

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

export const printerConflictMessage = "Принтер уже привязан к другой точке на этом устройстве. Сначала отвяжите его там.";

export function printerPointName() {
  return getCurrentWorkspace()?.name || getSession()?.workspaceName || "Основная точка";
}

function bindingTransport(settings) {
  switch (settings?.printer) {
    case "p83": return settings.transport === "usb" ? "usb" : "bluetooth";
    case "system": return "bluetooth";
    case "usb-escpos": return "usb";
    case "serial": return "serial";
    case "epson": return "epson";
  }
}

// Use the actual point preferences as the source of truth. Switching modes or
// unbinding releases the reservation without a second registry to synchronise.
export function printerBoundElsewhere(transport, deviceId) {
  const point = workspaceAccountId();
  if (!point || !deviceId || !transport) return false;
  const prefix = SETTINGS_KEY + ".";
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix) || key === prefix + point) continue;
      let saved;
      try { saved = JSON.parse(localStorage.getItem(key)); } catch { continue; }
      if (bindingTransport(saved) !== transport) continue;
      if ((transport === "epson" ? saved.epsonHost : saved.deviceId) === deviceId) return true;
    }
  } catch { /* Storage may be disabled. Never recover a device from a different scope. */ }
  return false;
}

export function hasPrinterConflict(settings) {
  return printerBoundElsewhere(bindingTransport(settings), settings.printer === "epson" ? settings.epsonHost : settings.deviceId);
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
    printer, transport, pointId: scope,
    printerAlias: typeof saved?.printerAlias === "string" ? saved.printerAlias.trim().slice(0, 40) : "",
    bindingConflict: saved ? hasPrinterConflict(saved) : false,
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
    // A terminal-wide legacy selection cannot identify the printer of a new point.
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

function refreshPrinterSettings(event) {
  if (event.type === "storage") {
    if (event.key && !event.key.startsWith(SETTINGS_KEY + ".") &&
        !["sales_app_workspace", "sales_app_session", SETTINGS_KEY].includes(event.key)) return;
    scope = workspaceAccountId();
    sessionSettings = readSettings();
  } else getReceiptExportSettings();
  for (const listener of settingsListeners) listener();
}

function subscribeToReceiptSettings(listener) {
  if (!settingsListeners.size) {
    window.addEventListener("sales-workspace-change", refreshPrinterSettings);
    window.addEventListener("storage", refreshPrinterSettings);
  }
  settingsListeners.add(listener);
  return () => {
    settingsListeners.delete(listener);
    if (!settingsListeners.size) {
      window.removeEventListener("sales-workspace-change", refreshPrinterSettings);
      window.removeEventListener("storage", refreshPrinterSettings);
    }
  };
}

export function useReceiptPrinterSettings() {
  return useSyncExternalStore(subscribeToReceiptSettings, getReceiptExportSettings, getReceiptExportSettings);
}

export function setReceiptExportSettings(settings) {
  // An old dialog may commit on blur after the workspace has changed.
  if ("pointId" in settings && settings.pointId !== workspaceAccountId()) return;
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
