import { useSyncExternalStore } from "react";
import { getReceiptExportSettings } from "./receiptExport.js";

const usb = globalThis.navigator?.usb;
const printerClass = 0x07;
const filters = [{ vendorId: 0x2d84 }, { vendorId: 0x2d85 }, { classCode: printerClass }];
const selectionKey = "okvion.p83UsbDevice";
const unavailable = "Для печати по USB откройте Okvion в Chrome на Android или компьютере.";
const interrupted = "Передача по USB прервалась. Проверьте кабель и ленту перед повтором.";

let connection = null;
let connectionAttempt = null;
let closing = Promise.resolve();
let rememberedDevice = null;
let approvedDevice = null;
let autoReconnectEnabled = false;
let permissionDenied = false;
let snapshot = {
  supported: typeof usb?.requestDevice === "function",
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

function update(changes) {
  snapshot = { ...snapshot, ...changes };
  for (const listener of listeners) listener();
}

export const getP83UsbPrinterSnapshot = () => snapshot;

export function useP83UsbPrinter() {
  return useSyncExternalStore(subscribe, getP83UsbPrinterSnapshot, getP83UsbPrinterSnapshot);
}

function deviceIdentity(device) {
  return {
    vendorId: device.vendorId,
    productId: device.productId,
    productName: device.productName ?? "",
    serialNumber: device.serialNumber ?? "",
  };
}

function matchesRememberedDevice(device) {
  if (!rememberedDevice) return false;
  const identity = deviceIdentity(device);
  return Object.keys(identity).every(key => identity[key] === rememberedDevice[key]);
}

function saveRememberedDevice() {
  try {
    globalThis.localStorage?.setItem(selectionKey, JSON.stringify(rememberedDevice));
  } catch {
    // Permission reuse is still available within the current session.
  }
}

function remember(device) {
  approvedDevice = device;
  rememberedDevice = { ...deviceIdentity(device), autoReconnect: true };
  saveRememberedDevice();
}

function findPrinterInterface(device) {
  // Select an actual printer interface on a composite device, never another USB class.
  for (const [configurationIndex, configuration] of device.configurations.entries()) {
    for (const usbInterface of configuration.interfaces) {
      for (const alternate of usbInterface.alternates) {
        if (alternate.interfaceClass !== printerClass) continue;
        const output = alternate.endpoints.find(endpoint => endpoint.type === "bulk" && endpoint.direction === "out");
        if (output) return { configuration, configurationIndex, usbInterface, alternate, output };
      }
    }
  }
  return null;
}

const isP83 = (name) => /(?:^|[^a-z0-9])P83(?:C[CD]?|[- ]D)?(?=$|[^a-z0-9])/i.test(name);

async function identifyPrinter(device, settings) {
  const { configurationIndex, usbInterface, alternate } = settings;
  // IEEE 1284 identifies P83 models whose USB product string is only "USB Composite Device".
  const result = await device.controlTransferIn({
    requestType: "class",
    recipient: "interface",
    request: 0,
    value: configurationIndex,
    index: (usbInterface.interfaceNumber << 8) | alternate.alternateSetting,
  }, 256).catch(() => null);
  const descriptor = result?.status === "ok" && result.data
    ? new TextDecoder().decode(result.data).replaceAll("\u0000", "")
    : "";
  const model = descriptor.match(/(?:MDL|MODEL):\s*([^;]+)/i)?.[1]?.trim();
  return model || device.productName || "";
}

async function closeDevice(device) {
  if (device?.opened) await device.close().catch(() => {});
}

function release(active, error = "") {
  if (connection !== active) return closing;
  connection = null;
  update({ status: "disconnected", deviceName: "", printing: false, error });
  closing = closeDevice(active.device);
  return closing;
}

export function disconnectP83UsbPrinter({ pauseReconnect = false } = {}) {
  if (pauseReconnect && rememberedDevice) {
    rememberedDevice.autoReconnect = false;
    saveRememberedDevice();
  }
  if (connection) return release(connection);
  if (snapshot.error) update({ error: "" });
  return closing;
}

export function connectP83UsbPrinter() {
  permissionDenied = false;
  return connectUsbPrinter(() => approvedDevice ?? usb.requestDevice({ filters }));
}

async function connectUsbPrinter(selectDevice) {
  if (!snapshot.supported) {
    update({ error: unavailable });
    return false;
  }
  if (connectionAttempt) return connectionAttempt;
  if (snapshot.status === "connected" && connection?.device?.opened) return true;
  if (connection) release(connection);

  const attempt = openUsbPrinter(selectDevice);
  connectionAttempt = attempt;
  try {
    return await attempt;
  } finally {
    connectionAttempt = null;
  }
}

async function openUsbPrinter(selectDevice) {
  const active = { device: null, endpoint: null };
  connection = active;
  update({ status: "connecting", error: "" });
  let step = "choose";
  try {
    // Call the chooser before any await so the button click still grants user activation.
    const device = await selectDevice();
    if (connection !== active) return false;
    const settings = findPrinterInterface(device);
    if (!settings) {
      await release(active, "У устройства нет USB-интерфейса принтера. В списке Chrome выберите P83.");
      return false;
    }

    await closing;
    if (connection !== active) return false;
    active.device = device;
    step = "open";
    await device.open();
    if (connection !== active) return false;
    const { configuration, usbInterface, alternate, output } = settings;
    step = "claim";
    if (device.configuration?.configurationValue !== configuration.configurationValue) {
      await device.selectConfiguration(configuration.configurationValue);
    }
    if (connection !== active) return false;
    await device.claimInterface(usbInterface.interfaceNumber);
    if (connection !== active) return false;
    if (usbInterface.alternate.alternateSetting !== alternate.alternateSetting) {
      await device.selectAlternateInterface(usbInterface.interfaceNumber, alternate.alternateSetting);
    }
    if (connection !== active) return false;
    step = "identify";
    const name = await identifyPrinter(device, settings);
    if (connection !== active) return false;
    if (!isP83(name)) {
      if (approvedDevice === device) approvedDevice = null;
      const message = name
        ? `Chrome подключил «${name}». В списке USB выберите Xprinter P83.`
        : "Подключённое по USB устройство не сообщило модель. Проверьте, что выбран P83.";
      await release(active, message);
      return false;
    }
    active.endpoint = output.endpointNumber;
    remember(device);
    update({ status: "connected", deviceName: name });
    return true;
  } catch (error) {
    if (active.device === approvedDevice) approvedDevice = null;
    let message = "Не удалось подключиться к P83. Проверьте кабель и подключите принтер заново.";
    if (step === "choose" && error?.name === "NotFoundError") {
      message = "USB-принтер не выбран. Если его нет в списке, проверьте кабель передачи данных и режим USB OTG на телефоне.";
    } else if (error?.name === "SecurityError" || error?.name === "NotAllowedError" || step === "open" && error?.name === "AccessDeniedError") {
      if (connection === active) permissionDenied = true;
      message = "Chrome не получил доступ к USB. Разрешите подключение в окне Android и повторите.";
    } else if (step === "claim") {
      message = "Chrome видит P83, но USB-интерфейс недоступен. Закройте другие программы печати и переподключите кабель.";
    }
    await release(active, message);
    return false;
  } finally {
    if (connection !== active) await closeDevice(active.device);
  }
}

function canRestoreUsbPrinter() {
  if (!autoReconnectEnabled || !snapshot.supported || typeof usb.getDevices !== "function" ||
      !rememberedDevice || rememberedDevice.autoReconnect === false || permissionDenied ||
      globalThis.document?.hidden) return false;
  const { printer, transport } = getReceiptExportSettings();
  return printer === "p83" && transport === "usb";
}

export async function restoreP83UsbPrinter() {
  if (!canRestoreUsbPrinter()) return false;
  if (connectionAttempt && !connection) await connectionAttempt;
  if (!canRestoreUsbPrinter()) return false;
  if (connectionAttempt) return connectionAttempt;
  if (snapshot.status === "connected" && connection?.device?.opened) return true;

  const devices = await usb.getDevices().catch(() => []);
  if (!canRestoreUsbPrinter()) return false;
  if (connectionAttempt) return connectionAttempt;
  const matches = devices.filter(matchesRememberedDevice);
  if (matches.length !== 1) return false;
  return connectUsbPrinter(() => matches[0]);
}

export function setP83UsbAutoReconnect(enabled) {
  autoReconnectEnabled = enabled;
  if (enabled) void restoreP83UsbPrinter();
  // An idle connection belongs to the terminal and can be reused on the next login.
  else if (snapshot.printing || snapshot.status === "connecting") void disconnectP83UsbPrinter();
}

export async function sendP83UsbPrinterData(frames) {
  const active = connection;
  if (!active?.device?.opened || active.endpoint == null) throw new Error("Сначала подключите P83 по USB.");
  if (snapshot.printing) throw new Error("Дождитесь завершения предыдущей отправки.");
  if (!Array.isArray(frames) || !frames.length || frames.some(frame => !(frame instanceof Uint8Array) || !frame.length)) {
    throw new Error("Не удалось подготовить чек к печати.");
  }

  update({ printing: true, error: "" });
  try {
    for (const frame of frames) {
      if (connection !== active || !active.device.opened) throw new Error(interrupted);
      const result = await active.device.transferOut(active.endpoint, frame);
      if (result.status !== "ok" || result.bytesWritten !== frame.byteLength) throw new Error(interrupted);
    }
    if (connection !== active || !active.device.opened) throw new Error(interrupted);
  } catch (error) {
    await release(active, interrupted);
    throw new Error(interrupted, { cause: error });
  } finally {
    if (connection === active) update({ printing: false });
  }
}

if (snapshot.supported) {
  try {
    rememberedDevice = JSON.parse(globalThis.localStorage?.getItem(selectionKey)) || null;
  } catch {
    // A previous selection is optional.
  }
  if (rememberedDevice && typeof usb.getDevices === "function") {
    usb.getDevices().then(devices => {
      const matches = devices.filter(matchesRememberedDevice);
      if (!approvedDevice && matches.length === 1) approvedDevice = matches[0];
    }).catch(() => {});
  }
  usb.addEventListener("connect", ({ device }) => {
    if (matchesRememberedDevice(device)) {
      approvedDevice = device;
      permissionDenied = false;
      void restoreP83UsbPrinter();
    }
  });
  usb.addEventListener("disconnect", ({ device }) => {
    if (approvedDevice === device) approvedDevice = null;
    if (connection?.device === device) {
      release(connection, snapshot.printing ? interrupted : "Кабель P83 отключён.");
    }
  });
  globalThis.document?.addEventListener("visibilitychange", () => {
    if (!document.hidden) void restoreP83UsbPrinter();
  });
}
