import { useSyncExternalStore } from "react";

// ESC/POS over BLE profile used by PT-220-class receipt printers.
const serviceID = "000018f0-0000-1000-8000-00805f9b34fb";
const writeID = "00002af1-0000-1000-8000-00805f9b34fb";
// Fits the payload of the minimum BLE ATT MTU.
const chunkSize = 20;
const unavailable = "Этот браузер не может подключиться к BLE-принтеру.";
const interrupted = "Связь с принтером прервалась. Проверьте, вышел ли чек, перед повторной печатью.";

let connection = null;
let connecting = false;
let snapshot = {
  supported: typeof globalThis.navigator?.bluetooth?.requestDevice === "function",
  status: "disconnected",
  deviceName: "",
  printing: false,
  error: "",
};
const listeners = new Set();
function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const getSnapshot = () => snapshot;

function update(changes) {
  snapshot = { ...snapshot, ...changes };
  for (const listener of listeners) listener();
}

export function useBluetoothPrinter() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function release(active, error = "") {
  if (connection !== active) return;
  connection = null;
  const { device, onDisconnect } = active;
  if (device) {
    device.removeEventListener("gattserverdisconnected", onDisconnect);
    if (device.gatt?.connected) device.gatt.disconnect();
  }
  update({ status: "disconnected", deviceName: "", printing: false, error });
}

export function disconnectBluetoothPrinter() {
  if (connection) release(connection);
}

export async function connectBluetoothPrinter() {
  if (!snapshot.supported) {
    update({ error: unavailable });
    return false;
  }
  if (connecting) return false;
  if (snapshot.status === "connected" && connection?.device?.gatt?.connected) return true;
  if (connection) release(connection);

  const active = { device: null, channel: null, onDisconnect: null };
  connection = active;
  connecting = true;
  update({ status: "connecting", error: "" });
  let chosen = false;
  try {
    const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [serviceID] }] });
    if (connection !== active) return false;
    chosen = true;
    if (!device.gatt) throw new Error("Missing GATT server");

    active.device = device;
    active.onDisconnect = () => release(active, snapshot.printing ? interrupted : "Принтер отключился.");
    device.addEventListener("gattserverdisconnected", active.onDisconnect);
    const server = await device.gatt.connect();
    if (connection !== active) {
      if (server.connected) server.disconnect();
      return false;
    }

    const service = await server.getPrimaryService(serviceID);
    const channel = await service.getCharacteristic(writeID);
    const withResponse = channel.properties.write && typeof channel.writeValueWithResponse === "function";
    const withoutResponse = channel.properties.writeWithoutResponse && typeof channel.writeValueWithoutResponse === "function";
    if (!withResponse && !withoutResponse) throw new Error("Missing writable printer characteristic");
    if (connection !== active) return false;
    if (!server.connected) throw new Error("Printer disconnected");

    active.channel = channel;
    active.withResponse = withResponse;
    update({ status: "connected", deviceName: device.name || "BLE-принтер" });
    return true;
  } catch (error) {
    let message = "Не удалось подключиться к принтеру. Проверьте питание и повторите подключение.";
    if (!chosen && error?.name === "NotFoundError") {
      message = "";
    } else if (error?.name === "NotAllowedError" || error?.name === "SecurityError") {
      message = "Разрешите браузеру доступ к Bluetooth.";
    } else if (chosen && error?.name === "NotFoundError") {
      message = "Принтер не предоставил совместимый канал печати.";
    }
    release(active, message);
    return false;
  } finally {
    connecting = false;
  }
}

export async function sendBluetoothPrinterData(bytes) {
  const active = connection;
  if (!active?.channel || !active.device.gatt.connected) {
    if (active?.channel) release(active);
    throw new Error("Подключите принтер перед печатью.");
  }
  if (snapshot.printing) throw new Error("Дождитесь завершения предыдущей отправки.");
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error("Не удалось подготовить чек к печати.");

  update({ printing: true, error: "" });
  try {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      if (connection !== active || !active.device.gatt.connected) throw new Error(interrupted);
      const chunk = bytes.subarray(offset, offset + chunkSize);
      if (active.withResponse) {
        await active.channel.writeValueWithResponse(chunk);
      } else {
        await active.channel.writeValueWithoutResponse(chunk);
        // Keep fast writes from overflowing small printer buffers.
        if (offset + chunkSize < bytes.length) await new Promise(resolve => setTimeout(resolve, 8));
      }
    }
    if (connection !== active || !active.device.gatt.connected) throw new Error(interrupted);
  } catch {
    if (!active.device.gatt.connected) release(active, interrupted);
    throw new Error(interrupted);
  } finally {
    if (connection === active) update({ printing: false });
  }
}
