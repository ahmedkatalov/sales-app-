import { isNativeApp, saveNative } from "./nativeTools.js";
import { useSyncExternalStore } from "react";

const SETTINGS_KEY = "okvion_receipt_export";
const DEFAULT_SETTINGS = { printer: "browser", format: "a4", transport: "bluetooth" };
const printerModels = ["browser", "system", "usb-escpos", "p83"];
const settingsListeners = new Set();
let sessionSettings = readSettings();

function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return {
      printer: printerModels.includes(saved?.printer) ? saved.printer : DEFAULT_SETTINGS.printer,
      format: ["a4", "53", "58", "80"].includes(saved?.format) && !(saved?.printer === "p83" && saved.format === "58")
        ? saved.format : "a4",
      transport: saved?.transport === "usb" ? "usb" : "bluetooth",
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function getReceiptExportSettings() {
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
  sessionSettings = settings;
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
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
