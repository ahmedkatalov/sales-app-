import { useSyncExternalStore } from "react";
import { isNativeApp } from "./nativeTools.js";
import { printerIO } from "./printerTimeout.js";
import { getReceiptExportSettings } from "./receiptExport.js";

const serial = !isNativeApp() && globalThis.navigator?.serial;
const selectionKey = "okvion.serialPrinter";
const interrupted = "Передача через COM-порт прервалась. Проверьте ленту перед повтором.";
const listeners = new Set();
const detached = new WeakSet();
const opening = new WeakSet();
let snapshot = {
  supported: typeof serial?.requestPort === "function" && typeof serial.getPorts === "function",
  status: "disconnected", model: "serial", printing: false, error: "", deviceId: "", deviceName: "",
};
let saved;
try { saved = JSON.parse(globalThis.localStorage?.getItem(selectionKey)); }
catch { /* The saved selection is optional. */ }

let enabled = false;
let generation = 0;
let connection;
let attempt;
let closing = Promise.resolve();

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function update(changes) {
  snapshot = { ...snapshot, ...changes };
  for (const listener of listeners) listener();
}

export const getSerialPrinterSnapshot = () => snapshot;

export function useSerialPrinter() {
  return useSyncExternalStore(subscribe, getSerialPrinterSnapshot, getSerialPrinterSnapshot);
}

function remember(selection) {
  saved = selection;
  try { globalThis.localStorage?.setItem(selectionKey, JSON.stringify(saved)); }
  catch { /* Reconnection still works until the tab closes. */ }
}

// Web Serial exposes interface/class identifiers, not hardware serial numbers.
// Never restore an unidentified port or guess between identical adapters.
function identity(port) {
  const { usbVendorId, usbProductId, bluetoothServiceClassId } = port.getInfo();
  if (Number.isInteger(usbVendorId) && Number.isInteger(usbProductId)) return `usb:${usbVendorId}:${usbProductId}`;
  if (bluetoothServiceClassId) return `bt:${bluetoothServiceClassId}`;
  return "";
}

function present(port) {
  return !detached.has(port) && port.connected !== false;
}

function closePort(port) {
  return printerIO(port.close(), { timeout: 3000 }).catch(() => {});
}

function release(error = "") {
  const active = connection;
  connection = null;
  if (active) {
    if (active.writer) {
      active.writer.abort().catch(() => {});
      active.writer.releaseLock();
      active.writer = null;
    }
    closing = closePort(active.port);
  }
  update({ status: "disconnected", printing: false, deviceName: "", deviceId: "", error });
  return closing;
}

export function disconnectSerialPrinter({ pauseReconnect = false } = {}) {
  generation++;
  attempt = null;
  if (pauseReconnect && saved) remember({ ...saved, paused: true });
  return release();
}

function selected() {
  return getReceiptExportSettings().printer === "serial";
}

function canRestore() {
  return enabled && !globalThis.document?.hidden && saved?.identity && saved.deviceId && !saved.paused;
}

async function openPort(manual, token) {
  const { baudRate } = getReceiptExportSettings();
  const current = () => generation === token && selected() && getReceiptExportSettings().baudRate === baudRate && (manual || canRestore());
  let port;
  let opened = false;
  try {
    if (manual) {
      // Keep user activation. A general COM port may not be a printer, so no
      // data is written until the operator explicitly initiates printing.
      port = await serial.requestPort();
    } else {
      const ports = await printerIO(serial.getPorts());
      if (!current()) return false;
      const matches = ports.filter(candidate => identity(candidate) === saved.identity);
      if (matches.length > 1) {
        remember({ ...saved, paused: true });
        update({ error: "Несколько одинаковых COM-портов. Выберите принтер вручную." });
        return false;
      }
      port = matches[0];
      if (!port || !present(port)) return false;
    }
    if (!current()) return false;
    if (connection?.port === port && connection.baudRate === baudRate && port.writable && present(port)) {
      update({ status: "connected", error: "" });
      return true;
    }
    if (connection) release();
    update({ status: "connecting", error: "" });
    await closing;
    if (!current() || (!manual && !present(port)) || opening.has(port)) return false;
    opening.add(port);
    const operation = Promise.resolve().then(() => port.open({ baudRate })).finally(() => opening.delete(port));
    await printerIO(operation, { onLate: () => closePort(port) });
    opened = true;
    if (!current() || !present(port) || !port.writable) return false;
    const id = identity(port);
    if (manual) {
      const deviceId = crypto.randomUUID?.() || crypto.getRandomValues(new Uint32Array(4)).join("-");
      remember({ identity: id, deviceId });
    }
    connection = { port, baudRate };
    const deviceName = id.startsWith("bt:") ? "ESC/POS · Bluetooth Classic" : `ESC/POS · COM · ${baudRate}`;
    update({ status: "connected", deviceName, deviceId: saved.deviceId, error: "" });
    return true;
  } catch (error) {
    if (generation !== token) return false;
    const denied = ["NotAllowedError", "SecurityError"].includes(error?.name);
    if (denied && !manual) remember({ ...saved, paused: true });
    const message = denied ? "Разрешите доступ к COM-порту принтера."
      : error?.name === "NotFoundError" ? "" : "Не удалось открыть COM-порт. Проверьте подключение и закройте другие программы печати.";
    update({ status: connection ? "connected" : "disconnected", error: message });
    return false;
  } finally {
    if (opened && connection?.port !== port) await closePort(port);
    if (generation === token && snapshot.status === "connecting") update({ status: connection ? "connected" : "disconnected" });
  }
}

function connect(manual, chooseDevice = false) {
  if (!snapshot.supported || !selected() || snapshot.printing) return Promise.resolve(false);
  // A slow background enumeration must not swallow a click or consume the
  // user activation required by requestPort(). Supersede it before opening.
  if (attempt && (!manual || attempt.manual || snapshot.status === "connecting")) {
    return !manual && attempt.manual ? Promise.resolve(false) : attempt.promise;
  }
  if (connection && !chooseDevice) {
    if (connection.port.writable && present(connection.port) && connection.baudRate === getReceiptExportSettings().baudRate) {
      return Promise.resolve(true);
    }
    release("COM-порт отключён.");
  }
  if (!manual && !canRestore()) return Promise.resolve(false);
  const token = ++generation;
  if (manual) update({ status: "connecting", error: "" });
  const promise = openPort(manual, token).finally(() => {
    if (generation === token) attempt = null;
  });
  attempt = { manual, promise };
  return promise;
}

export function connectSerialPrinter({ chooseDevice = false } = {}) {
  return connect(true, chooseDevice);
}

export const restoreSerialPrinter = () => connect(false);

export function setSerialAutoReconnect(value) {
  enabled = value;
  if (enabled) void restoreSerialPrinter();
  else void disconnectSerialPrinter();
}

export async function sendSerialPrinterData(data) {
  const active = connection;
  if (!selected() || snapshot.status !== "connected" || !active?.port.writable || !present(active.port) ||
      active.baudRate !== getReceiptExportSettings().baudRate) {
    throw new Error("Сначала подключите принтер через COM-порт.");
  }
  if (snapshot.printing) throw new Error("Предыдущий чек ещё передаётся.");
  if (!(data instanceof Uint8Array) || !data.length) throw new Error("Не удалось подготовить чек к печати.");
  update({ printing: true, error: "" });
  try {
    active.writer = active.port.writable.getWriter();
    // Bound a single write rather than timing out a long receipt at 9600 baud.
    for (let i = 0; i < data.length; i += 4096) {
      if (connection !== active || !present(active.port) || !selected()) throw new Error(interrupted);
      await printerIO(active.writer.write(data.subarray(i, i + 4096)));
    }
    if (connection !== active || !present(active.port)) throw new Error(interrupted);
  } catch (error) {
    if (connection === active) await release(interrupted);
    throw new Error(interrupted, { cause: error });
  } finally {
    if (connection === active) {
      active.writer.releaseLock();
      active.writer = null;
      update({ printing: false });
    }
  }
}

if (snapshot.supported) {
  serial.addEventListener("connect", ({ target }) => {
    detached.delete(target);
    void restoreSerialPrinter();
  });
  serial.addEventListener("disconnect", ({ target }) => {
    detached.add(target);
    if (connection?.port === target) release(snapshot.printing ? interrupted : "COM-порт отключён.");
  });
  globalThis.document?.addEventListener("visibilitychange", () => { if (!document.hidden) void restoreSerialPrinter(); });
}
