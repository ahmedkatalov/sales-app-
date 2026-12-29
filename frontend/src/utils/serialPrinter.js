import { useSyncExternalStore } from "react";
import { isNativeApp } from "./nativeTools.js";
import { printerIO } from "./printerTimeout.js";
import { getReceiptExportSettings, printerBoundElsewhere, printerConflictMessage } from "./receiptExport.js";
import { localPrinterIdentity } from "./localPrinterIdentity.js";

const serial = !isNativeApp() && globalThis.navigator?.serial;
const memory = localPrinterIdentity("okvion.serialPrinter", "serial");
const interrupted = "Передача через COM-порт прервалась. Проверьте ленту перед повтором.";
const listeners = new Set();
const detached = new WeakSet();
const opening = new WeakSet();
let snapshot = {
  supported: typeof serial?.requestPort === "function" && typeof serial.getPorts === "function",
  status: "disconnected", model: "serial", printing: false, error: "", deviceId: "", deviceName: "",
};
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
  const saved = pauseReconnect && memory.read();
  if (saved) memory.save({ ...saved, paused: true });
  return release();
}

function selected() {
  return getReceiptExportSettings().printer === "serial";
}

function canRestore(saved) {
  return enabled && !globalThis.document?.hidden && saved?.identity && saved.deviceId && !saved.paused && memory.matchesPoint(saved.deviceId);
}

async function openPort(manual, token, saved) {
  const { baudRate, pointId } = getReceiptExportSettings();
  const current = () => generation === token && selected() && getReceiptExportSettings().pointId === pointId &&
    getReceiptExportSettings().baudRate === baudRate && (manual || canRestore(saved));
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
      if (!matches.length) return false;
      const duplicate = memory.claimedElsewhere(record => record.identity === saved.identity);
      if (matches.length > 1 || duplicate) {
        // An explicitly chosen handle can distinguish two points' identical
        // adapters while this tab lives. A class ID cannot do so after reload.
        port = memory.handle();
        if (!duplicate || !matches.includes(port) || memory.knownId(port) !== saved.deviceId) {
          // Keep waiting for the known port when only the other point's port
          // is plugged in. Ambiguous new handles require a manual selection.
          if (!duplicate || !port) memory.save({ ...saved, paused: true });
          update({ error: "Несколько одинаковых COM-портов. Выберите принтер вручную." });
          return false;
        }
      } else {
        port = matches[0];
      }
      if (!port || !present(port)) return false;
    }
    if (!current()) return false;
    const deviceId = memory.idFor(port, !manual && saved.deviceId);
    if (printerBoundElsewhere("serial", deviceId) || (!manual && !memory.matchesPoint(deviceId))) {
      update({ status: connection ? "connected" : "disconnected", error: printerConflictMessage });
      return false;
    }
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
    memory.save({ identity: id, deviceId }, port);
    connection = { port, baudRate, pointId };
    const deviceName = id.startsWith("bt:") ? "ESC/POS · Bluetooth Classic" : `ESC/POS · COM · ${baudRate}`;
    update({ status: "connected", deviceName, deviceId, error: "" });
    return true;
  } catch (error) {
    if (!current()) return false;
    const denied = ["NotAllowedError", "SecurityError"].includes(error?.name);
    if (denied && !manual) memory.save({ ...saved, paused: true });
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
  if (snapshot.printing) return Promise.resolve(false);
  const { pointId } = getReceiptExportSettings();
  if ((connection && connection.pointId !== pointId) || (attempt && attempt.pointId !== pointId)) {
    disconnectSerialPrinter();
  }
  if (!snapshot.supported || !selected()) return Promise.resolve(false);
  // A slow background enumeration must not swallow a click or consume the
  // user activation required by requestPort(). Supersede it before opening.
  if (attempt && (!manual || attempt.manual || snapshot.status === "connecting")) {
    return !manual && attempt.manual ? Promise.resolve(false) : attempt.promise;
  }
  if (connection && !chooseDevice) {
    if (connection.port.writable && present(connection.port) && memory.matchesPoint(snapshot.deviceId) &&
        connection.baudRate === getReceiptExportSettings().baudRate) {
      return Promise.resolve(true);
    }
    release("COM-порт отключён.");
  }
  const saved = memory.read();
  if (!manual && !canRestore(saved)) return Promise.resolve(false);
  const token = ++generation;
  if (manual) update({ status: "connecting", error: "" });
  const promise = openPort(manual, token, saved).finally(() => {
    if (generation === token) attempt = null;
  });
  attempt = { pointId, manual, promise };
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
  const bound = () => {
    const settings = getReceiptExportSettings();
    return settings.printer === "serial" && active.pointId === settings.pointId &&
      active.baudRate === settings.baudRate && memory.matchesPoint(snapshot.deviceId, settings);
  };
  if (snapshot.status !== "connected" || !active?.port.writable || !present(active.port) || !bound()) {
    throw new Error("Сначала подключите принтер через COM-порт.");
  }
  if (snapshot.printing) throw new Error("Предыдущий чек ещё передаётся.");
  if (!(data instanceof Uint8Array) || !data.length) throw new Error("Не удалось подготовить чек к печати.");
  update({ printing: true, error: "" });
  try {
    active.writer = active.port.writable.getWriter();
    // Bound a single write rather than timing out a long receipt at 9600 baud.
    for (let i = 0; i < data.length; i += 4096) {
      if (connection !== active || !present(active.port)) throw new Error(interrupted);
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
