const SETTINGS_KEY = "okvion_receipt_export";
const DEFAULT_SETTINGS = { printer: "system", format: "a4", transport: "bluetooth" };
let sessionSettings;

export function getReceiptExportSettings() {
  if (sessionSettings) return sessionSettings;
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return {
      printer: saved?.printer === "p83" ? "p83" : "system",
      format: ["a4", "53", "80"].includes(saved?.format) ? saved.format : "a4",
      transport: saved?.transport === "usb" ? "usb" : "bluetooth",
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function setReceiptExportSettings(settings) {
  sessionSettings = settings;
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
  catch { /* The preference still applies in this tab. */ }
}

export function downloadReceiptPdf(blob, filename) {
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
