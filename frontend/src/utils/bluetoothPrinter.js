import { useSyncExternalStore } from "react";
import { createAndroidPrinter } from "./androidPrinter.js";
import { getReceiptExportSettings } from "./receiptExport.js";
import { printerIO } from "./printerTimeout.js";
import { p83Model } from "./printerModel.js";

const escPos = {
  service: "000018f0-0000-1000-8000-00805f9b34fb",
  write: "00002af1-0000-1000-8000-00805f9b34fb",
};
// XLife's Bluetooth service for Xprinter P83.
const p83 = {
  service: "0000ff00-0000-1000-8000-00805f9b34fb",
  write: "0000ff02-0000-1000-8000-00805f9b34fb",
  notify: "0000ff01-0000-1000-8000-00805f9b34fb",
  flowControl: "0000ff03-0000-1000-8000-00805f9b34fb",
};
const p83StatusRequest = Uint8Array.of(0x64, 0x10, 0, 0, 0, 0, 0, 0, 0, 0x9b);
const p83BatchProbe = Uint8Array.of(...p83StatusRequest, ...p83StatusRequest);
const p83StatusReply = 0xff;
const p83StatusTimeout = 700;
const p83RasterCommand = 0x03;
// Astra reports physical printing, cutting and feeding separately from queue flags.
const p83MotionFlags = 0x07;
const p83MotionTimeout = 5000;
const p83StatusInterval = 350;
// Fits the payload of the minimum BLE ATT MTU.
const chunkSize = 20;
const unavailable = "Этот браузер не может подключиться к BLE-принтеру.";
const interrupted = "Связь с принтером прервалась. Проверьте, вышел ли чек, перед повторной печатью.";
const bluetooth = globalThis.navigator?.bluetooth;
const selectionKey = "okvion.bluetoothPrinters";

let connection = null;
let connectionAttempt = null;
let autoReconnectEnabled = false;
let restoreGeneration = 0;
let reconnectTimer = null;
const rememberedPrinters = readRememberedPrinters();
const knownDevices = new Map();
const requiredPermissions = new Map();
const restoreAttempts = new Map();
const android = createAndroidPrinter("bluetooth", () => snapshot, update);
let snapshot = {
  supported: Boolean(android) || typeof bluetooth?.requestDevice === "function",
  autoReconnectSupported: Boolean(android) || typeof bluetooth?.getDevices === "function",
  status: "disconnected",
  model: null,
  deviceId: "",
  deviceName: "",
  printing: false,
  error: "",
};
const listeners = new Set();
function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export const getBluetoothPrinterSnapshot = () => snapshot;

export function getBluetoothPrinterRestoreState(model = selectedBluetoothModel()) {
  if (android) return android.getRestoreState(model);
  const remembered = rememberedPrinters[model];
  return {
    remembered: Boolean(remembered),
    paused: remembered?.autoReconnect === false,
    needsPermission: requiredPermissions.has(model),
  };
}

function update(changes) {
  snapshot = { ...snapshot, ...changes };
  for (const listener of listeners) listener();
}

export function useBluetoothPrinter() {
  return useSyncExternalStore(subscribe, getBluetoothPrinterSnapshot, getBluetoothPrinterSnapshot);
}

function readRememberedPrinters() {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(selectionKey));
    const printers = {};
    for (const model of ["system", "p83"]) {
      const entry = saved?.[model];
      if (typeof entry?.id === "string" && entry.id) {
        printers[model] = { id: entry.id, autoReconnect: entry.autoReconnect !== false };
      }
    }
    return printers;
  } catch {
    return {};
  }
}

function saveRememberedPrinters() {
  try {
    globalThis.localStorage?.setItem(selectionKey, JSON.stringify(rememberedPrinters));
  } catch {
    // The chosen printer is still available within the current session.
  }
}

function rememberPrinter(model, device) {
  if (!device.id) return;
  knownDevices.set(model, device);
  requiredPermissions.delete(model);
  rememberedPrinters[model] = { id: device.id, autoReconnect: true };
  saveRememberedPrinters();
}

function selectedBluetoothModel() {
  const { printer, transport } = getReceiptExportSettings();
  if (printer === "system" || (!android && printer === "p83" && transport === "bluetooth")) return printer;
  return null;
}

function canRestoreBluetoothPrinter(model) {
  return autoReconnectEnabled && snapshot.supported && model && model === selectedBluetoothModel() &&
    rememberedPrinters[model]?.autoReconnect && requiredPermissions.get(model) !== "denied" &&
    !globalThis.document?.hidden;
}

const isPermissionError = error => error?.name === "NotAllowedError" || error?.name === "SecurityError";

function requireBluetoothPermission(model, reason) {
  knownDevices.delete(model);
  if (requiredPermissions.get(model) === reason) return;
  requiredPermissions.set(model, reason);
  update({});
}

function clearReconnectTimer() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function closeLink(active) {
  active.cancelStatusRead?.();
  const { device, onDisconnect } = active;
  if (device) {
    device.removeEventListener("gattserverdisconnected", onDisconnect);
    if (connection?.device !== device && device.gatt?.connected) device.gatt.disconnect();
  }
}

function release(active, error = "") {
  if (connection !== active) return;
  connection = null;
  closeLink(active);
  update({ status: "disconnected", model: null, deviceId: "", deviceName: "", printing: false, error });
}

export function disconnectBluetoothPrinter({ pauseReconnect = false } = {}) {
  if (android) return android.disconnect(pauseReconnect);
  restoreGeneration++;
  clearReconnectTimer();
  const model = connection?.model ?? selectedBluetoothModel();
  if (pauseReconnect && model && rememberedPrinters[model]) {
    rememberedPrinters[model].autoReconnect = false;
    saveRememberedPrinters();
  }
  if (connection) release(connection);
  else if (snapshot.error || pauseReconnect) update({ error: "" });
}

function getChooserOptions(profile) {
  if (profile === escPos) return { filters: [{ services: [escPos.service] }] };
  const optionalServices = profile ? [p83.service] : [escPos.service, p83.service];
  const filters = optionalServices.map(service => ({ services: [service] }));
  // Some devices broadcast the model name without advertising the service UUID.
  for (const namePrefix of ["P83", "Xlife", "XLife", "XLIFE", "Xprinter P83", "XP-P83"]) {
    filters.push({ namePrefix });
  }
  if (!profile) {
    for (const namePrefix of ["POS", "XP-", "Xprinter", "MTP-", "RPP", "Printer", "BT Printer"]) {
      filters.push({ namePrefix });
    }
  }
  return { filters, optionalServices };
}

export function connectAutoBluetoothPrinter() {
  if (android) return android.connect("auto", true);
  return connectBluetoothPrinter("auto", { chooseDevice: true });
}

export function connectBluetoothPrinter(model = "system", { chooseDevice = false } = {}) {
  if (android) return model === "system" ? android.connect(model, chooseDevice) : Promise.resolve(false);
  restoreGeneration++;
  clearReconnectTimer();
  const knownDevice = chooseDevice ? null : knownDevices.get(model);
  const selectDevice = profile => knownDevice ?? bluetooth.requestDevice(getChooserOptions(profile));
  return connectToPrinter(model, selectDevice, { chooseDevice, manual: true });
}

async function connectToPrinter(model, selectDevice, { retryOnDrop = true, chooseDevice = false, manual = false }) {
  if (model !== "system" && model !== "p83" && !(model === "auto" && chooseDevice)) return false;
  if (!snapshot.supported) {
    update({ error: unavailable });
    return false;
  }
  if (connectionAttempt) return connectionAttempt.model === model && connectionAttempt.promise;
  if (snapshot.printing) return false;
  const connected = snapshot.status === "connected" && connection?.device?.gatt?.connected;
  if (!chooseDevice && connected && connection.model === model) return true;
  if (connection && !(chooseDevice && connected)) release(connection);

  const promise = openPrinterConnection(model, selectDevice, retryOnDrop);
  connectionAttempt = { model, promise, manual };
  try {
    return await promise;
  } finally {
    connectionAttempt = null;
  }
}

function onPrinterDisconnect(active) {
  if (connection !== active) return;
  const wasPrinting = snapshot.printing;
  const retry = active.retryOnDrop && snapshot.status === "connected" && !wasPrinting;
  release(active, wasPrinting ? interrupted : "Принтер отключился.");
  if (retry && canRestoreBluetoothPrinter(active.model)) {
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      // One attempt after a dropped link. A second drop waits for a new foreground visit or a manual connection.
      void startBluetoothRestore(active.model, false);
    }, 750);
  }
}

async function openPrinterConnection(model, selectDevice, retryOnDrop) {
  const automatic = model === "auto";
  let profile = automatic ? null : model === "p83" ? p83 : escPos;
  const previous = connection;
  const previousName = snapshot.deviceName;
  const active = { model, retryOnDrop, device: null, channel: null, onDisconnect: null };
  if (!previous) connection = active;
  update({ status: "connecting", model: automatic ? null : model, error: "" });
  const connectionFailed = (error) => {
    if (previous && connection === previous) {
      if (previous.device.gatt.connected) {
        update({ status: "connected", model: previous.model, deviceName: previousName, error });
      } else {
        release(previous, error);
      }
    } else {
      release(active, error);
    }
    return false;
  };
  let chosen = false;
  try {
    // Invoke requestDevice before awaiting to retain the user's click activation.
    const device = await selectDevice(profile);
    if (connection !== (previous ?? active)) return false;
    chosen = true;
    if ((automatic || profile === p83) && /P83[\s_-]*CC/i.test(device.name || "")) {
      return connectionFailed("Для P83CC нужен другой протокол Bluetooth. Подключите принтер по USB.");
    }
    if (automatic) {
      // FF00 alone is a generic vendor service. Require the P83 name as well as
      // its actual write and status channels before choosing the XLife encoder.
      profile = p83Model(device.name) ? p83 : escPos;
      model = profile === p83 ? "p83" : "system";
      active.model = model;
    }
    if (!device.gatt) throw new DOMException("Missing GATT server", "NotFoundError");
    if (previous?.model === model && previous.device.gatt.connected &&
        (previous.device === device || (device.id && previous.device.id === device.id))) {
      rememberPrinter(model, previous.device);
      update({ status: "connected", model, deviceName: previousName });
      return true;
    }

    active.device = device;
    active.onDisconnect = () => onPrinterDisconnect(active);
    device.addEventListener("gattserverdisconnected", active.onDisconnect);
    const server = await printerIO(device.gatt.connect(), {
      onLate(server) {
        if (connection?.device !== device && server.connected) server.disconnect();
      },
    });
    if (connection !== (previous ?? active)) {
      if (server.connected) server.disconnect();
      return false;
    }

    const service = await printerIO(server.getPrimaryService(profile.service));
    const channel = await printerIO(service.getCharacteristic(profile.write));
    const withResponse = channel.properties.write && typeof channel.writeValueWithResponse === "function";
    const withoutResponse = channel.properties.writeWithoutResponse && typeof channel.writeValueWithoutResponse === "function";
    if (!withResponse && !withoutResponse) throw new DOMException("Missing writable printer characteristic", "NotFoundError");
    if (profile === p83) {
      // The vendor driver disables credit notifications for a standard P83.
      const flowControl = await printerIO(service.getCharacteristic(profile.flowControl).catch(() => null));
      if (flowControl?.properties.notify) {
        await printerIO(flowControl.startNotifications());
        await printerIO(flowControl.stopNotifications());
      }
      active.notifications = await printerIO(service.getCharacteristic(profile.notify));
      await printerIO(active.notifications.startNotifications());
    }
    if (connection !== (previous ?? active)) return false;
    if (!server.connected) throw new Error("Printer disconnected");

    active.channel = channel;
    active.withResponse = withResponse;
    // Keep the old printer usable if the new choice is cancelled or incompatible.
    connection = active;
    if (previous) closeLink(previous);
    rememberPrinter(model, device);
    update({ status: "connected", model, deviceId: device.id || "", deviceName: device.name || (profile === p83 ? "Xprinter P83" : "BLE-принтер") });
    return true;
  } catch (error) {
    let message = profile === p83
      ? "Не удалось подключиться к P83. Включите принтер, закройте XLife Pro и повторите подключение."
      : "Не удалось подключиться к принтеру. Проверьте питание и повторите подключение.";
    if (!chosen && (error?.name === "NotFoundError" || error?.name === "AbortError")) {
      message = "";
    } else if (isPermissionError(error)) {
      message = "Разрешите браузеру доступ к Bluetooth.";
      if (chosen && !automatic && connection === active) requireBluetoothPermission(model, "denied");
    } else if (chosen && error?.name === "NotFoundError") {
      message = "Принтер не предоставил совместимый канал печати.";
    }
    return connectionFailed(message);
  } finally {
    if (previous && connection !== active) closeLink(active);
  }
}

export function restoreBluetoothPrinter() {
  if (android) {
    const model = selectedBluetoothModel();
    return autoReconnectEnabled && model && !globalThis.document?.hidden ? android.restore(model) : Promise.resolve(false);
  }
  clearReconnectTimer();
  return startBluetoothRestore(selectedBluetoothModel(), true);
}

async function startBluetoothRestore(model, retryOnDrop) {
  if (!canRestoreBluetoothPrinter(model) || connectionAttempt?.manual) return false;
  if (restoreAttempts.has(model)) return restoreAttempts.get(model);
  const promise = restoreRememberedBluetoothPrinter(model, retryOnDrop);
  restoreAttempts.set(model, promise);
  try {
    return await promise;
  } finally {
    restoreAttempts.delete(model);
  }
}

async function restoreRememberedBluetoothPrinter(model, retryOnDrop) {
  const generation = restoreGeneration;
  if (connectionAttempt && (!connection || connectionAttempt.model !== model)) await connectionAttempt.promise;
  if (generation !== restoreGeneration || !canRestoreBluetoothPrinter(model) || connectionAttempt?.manual) return false;
  if (connectionAttempt) return connectionAttempt.model === model && connectionAttempt.promise;
  if (snapshot.status === "connected" && connection?.model === model) {
    if (connection.device.gatt.connected) return true;
    // A sleeping tab can miss gattserverdisconnected. Never keep a stale green indicator.
    release(connection, snapshot.printing ? interrupted : "Принтер отключился.");
  }

  const id = rememberedPrinters[model].id;
  const { device, reason } = await findRememberedBluetoothDevice(model, id);
  if (generation !== restoreGeneration || !canRestoreBluetoothPrinter(model) || rememberedPrinters[model].id !== id) return false;
  if (!device) {
    if (reason) requireBluetoothPermission(model, reason);
    return false;
  }
  knownDevices.set(model, device);
  if (requiredPermissions.delete(model)) update({});
  return connectToPrinter(model, () => device, { retryOnDrop });
}

async function findRememberedBluetoothDevice(model, id) {
  const known = knownDevices.get(model);
  if (typeof bluetooth.getDevices !== "function") return known?.id === id ? { device: known } : { reason: "missing" };
  try {
    const devices = await printerIO(bluetooth.getDevices());
    const device = devices.find(item => item.id === id);
    // An empty match means the browser no longer grants access to the saved device.
    return device ? { device } : { reason: "missing" };
  } catch (error) {
    if (isPermissionError(error)) return { reason: "denied" };
    // A temporary enumeration failure can reuse a device already seen in this tab.
    return { device: known?.id === id ? known : null };
  }
}

export function setBluetoothPrinterAutoReconnect(enabled) {
  if (!enabled) restoreGeneration++;
  autoReconnectEnabled = enabled;
  if (enabled) void restoreBluetoothPrinter();
  else {
    clearReconnectTimer();
    // Keep an idle printer available for the next cashier, but stop work owned by the active session.
    if (snapshot.printing || snapshot.status === "connecting") disconnectBluetoothPrinter();
  }
}

if (snapshot.supported) {
  android?.onChange(() => autoReconnectEnabled && selectedBluetoothModel());
  if (!android) bluetooth.addEventListener?.("availabilitychanged", ({ value }) => {
    if (value) void restoreBluetoothPrinter();
    else if (connection?.device) release(connection, snapshot.printing ? interrupted : "Включите Bluetooth.");
  });
  globalThis.document?.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    const model = android && autoReconnectEnabled && selectedBluetoothModel();
    if (model) void android.restore(model, true);
    else void restoreBluetoothPrinter();
  });
}

function requireConnection(active) {
  if (connection !== active || !active.device.gatt.connected) throw new Error(interrupted);
}

function negotiatedWriteSize(active) {
  const size = active.device.gatt.maxWriteWithoutResponseSize;
  return Number.isInteger(size) && size >= chunkSize ? Math.min(size, 512) : null;
}

async function writePrinterFrame(active, bytes) {
  const maxChunk = active.model === "p83"
    ? (active.withResponse ? 512 : negotiatedWriteSize(active) ?? chunkSize)
    : chunkSize;
  for (let offset = 0; offset < bytes.length; offset += maxChunk) {
    requireConnection(active);
    const chunk = bytes.subarray(offset, offset + maxChunk);
    try {
      if (active.withResponse) await printerIO(active.channel.writeValueWithResponse(chunk));
      else await printerIO(active.channel.writeValueWithoutResponse(chunk));
    } catch (error) {
      throw new Error(interrupted, { cause: error });
    }
    // Keep fast writes from overflowing small printer buffers.
    if (!active.withResponse && (active.model === "p83" || offset + maxChunk < bytes.length)) {
      await new Promise(resolve => setTimeout(resolve, 8));
    }
  }
}

async function writeP83Frames(active, frames) {
  for (let first = 0; first < frames.length;) {
    let end = first + 1;
    let length = frames[first].length;
    // Keep job boundaries and paper-feed commands in their own acknowledged writes.
    const batchSize = frames[first][1] === p83RasterCommand ? active.batchSize : 0;
    while (end < frames.length && frames[end][1] === p83RasterCommand && length + frames[end].length <= batchSize) {
      length += frames[end].length;
      end += 1;
    }
    if (end === first + 1) {
      await writePrinterFrame(active, frames[first]);
    } else {
      const batch = new Uint8Array(length);
      let offset = 0;
      for (let index = first; index < end; index += 1) {
        batch.set(frames[index], offset);
        offset += frames[index].length;
      }
      requireConnection(active);
      try {
        await printerIO(active.channel.writeValueWithResponse(batch));
      } catch (error) {
        // GATT rejected the length without applying the write. Only this error is safe to retry.
        if (error?.name !== "InvalidModificationError") throw new Error(interrupted, { cause: error });
        active.batchSize = 0;
        continue;
      }
    }
    first = end;
  }
}

async function readP83Statuses(active, probeBatching = false) {
  const characteristic = active.notifications;
  const statuses = [];
  let packet = new Uint8Array();
  let timer;
  let finish;
  const response = new Promise((resolve) => { finish = resolve; });
  const onData = (event) => {
    const value = event.target.value;
    if (!value?.byteLength) return;
    const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const next = new Uint8Array(packet.length + chunk.length);
    next.set(packet);
    next.set(chunk, packet.length);
    packet = next;
    while (packet.length >= 5) {
      const start = packet.indexOf(0x64);
      if (start !== 0) {
        packet = packet.subarray(start < 0 ? packet.length : start);
        continue;
      }
      const payloadLength = packet[3] | (packet[4] << 8);
      if (payloadLength > 128) {
        packet = packet.subarray(1);
        continue;
      }
      const frameLength = payloadLength + 10;
      if (packet.length < frameLength) return;
      if (packet[frameLength - 1] !== 0x9b) {
        packet = packet.subarray(1);
        continue;
      }
      // Other printer notifications can arrive before the status reply.
      if (packet[1] === p83StatusReply && payloadLength >= 3) {
        statuses.push({ activity: packet[5], faults: packet[7] });
        if (statuses.length === (probeBatching ? 2 : 1)) {
          finish(statuses);
          return;
        }
      }
      packet = packet.subarray(frameLength);
    }
  };
  characteristic.addEventListener("characteristicvaluechanged", onData);
  active.cancelStatusRead = () => finish(statuses);
  try {
    // Older firmware may omit the reply. A missing reply does not confirm print success.
    timer = setTimeout(active.cancelStatusRead, p83StatusTimeout);
    await writePrinterFrame(active, probeBatching ? p83BatchProbe : p83StatusRequest);
    return await response;
  } finally {
    clearTimeout(timer);
    characteristic.removeEventListener("characteristicvaluechanged", onData);
    active.cancelStatusRead = null;
  }
}

function checkP83Faults(status, afterSending = false) {
  if (!status) return;
  const retry = afterSending
    ? "Перед повтором проверьте, вышел ли чек полностью."
    : "Затем повторите печать.";
  if (status.faults & 1) throw new Error(`Закройте крышку принтера P83. ${retry}`);
  if (status.faults & 8) throw new Error(`Вставьте бумагу в P83. ${retry}`);
  if (status.faults & 4) throw new Error(`P83 перегрелся. Дайте ему остыть. ${retry}`);
}

function hasP83Motion(status) {
  return Boolean(status?.activity & p83MotionFlags);
}

async function waitForP83Idle(active, status) {
  checkP83Faults(status);
  const deadline = Date.now() + p83MotionTimeout;
  while (hasP83Motion(status)) {
    if (Date.now() >= deadline) {
      throw new Error("P83 всё ещё сообщает о печати или подаче бумаги. Проверьте принтер перед повтором.");
    }
    await new Promise(resolve => setTimeout(resolve, p83StatusInterval));
    const [latest] = await readP83Statuses(active);
    requireConnection(active);
    status = latest ?? status;
    checkP83Faults(status);
  }
  return status;
}

async function sendP83Frames(active, frames) {
  const probeBatching = active.withResponse && active.batchSize === undefined;
  let statuses;
  try {
    statuses = await readP83Statuses(active, probeBatching);
  } catch (error) {
    if (!probeBatching || error.cause?.name !== "InvalidModificationError") throw error;
    requireConnection(active);
    active.batchSize = 0;
    statuses = await readP83Statuses(active);
  }
  if (probeBatching) {
    // Two harmless replies confirm this printer accepts adjacent Astra frames in one GATT write.
    active.batchSize = statuses.length === 2 ? negotiatedWriteSize(active) ?? 244 : 0;
  }
  requireConnection(active);
  const status = await waitForP83Idle(active, statuses.at(-1));
  await writeP83Frames(active, frames);
  if (status) {
    const [after] = await readP83Statuses(active);
    checkP83Faults(after, true);
    if (hasP83Motion(after)) {
      await new Promise(resolve => setTimeout(resolve, 450));
      const [followUp] = await readP83Statuses(active);
      checkP83Faults(followUp, true);
    }
  }
}

export async function sendBluetoothPrinterData(data, model = "system") {
  if (android) return android.send(data, model);
  const active = connection;
  if (snapshot.status === "connecting") throw new Error("Дождитесь подключения принтера.");
  if (!active?.channel || !active.device.gatt.connected) {
    if (active?.channel) release(active);
    throw new Error("Подключите принтер перед печатью.");
  }
  if (active.model !== model) throw new Error("Подключите выбранную модель принтера перед печатью.");
  if (snapshot.printing) throw new Error("Дождитесь завершения предыдущей отправки.");
  const frames = model === "p83" && Array.isArray(data) ? data : [data];
  if (!frames.length || frames.some(frame => !(frame instanceof Uint8Array) || !frame.length)) {
    throw new Error("Не удалось подготовить чек к печати.");
  }

  update({ printing: true, error: "" });
  try {
    if (model === "p83") await sendP83Frames(active, frames);
    else for (const frame of frames) await writePrinterFrame(active, frame);
    requireConnection(active);
  } catch (error) {
    if (!active.device.gatt.connected || error.message === interrupted) release(active, interrupted);
    throw error;
  } finally {
    if (connection === active) update({ printing: false });
  }
}
