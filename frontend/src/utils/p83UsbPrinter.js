import { useSyncExternalStore } from "react";
import { createAndroidPrinter } from "./androidPrinter.js";
import { getReceiptExportSettings } from "./receiptExport.js";

const usb = globalThis.navigator?.usb;
const printerClass = 0x07;
const printerClassFilter = { classCode: printerClass };
const profiles = new Map([
  ["p83", {
    selectionKey: "okvion.p83UsbDevice",
    filters: [{ vendorId: 0x2d84 }, { vendorId: 0x2d85 }, printerClassFilter],
    fallbackName: "Xprinter P83",
  }],
  ["usb-escpos", {
    selectionKey: "okvion.escPosUsbDevice",
    filters: [printerClassFilter],
    fallbackName: "USB-принтер",
  }],
]);
const unavailable = "Для печати по USB откройте Okvion в Chrome на Android или компьютере.";
const interrupted = "Передача по USB прервалась. Проверьте кабель и ленту перед повтором.";

let connection = null;
let connectionAttempt = null;
let deviceEnumeration = null;
let closing = Promise.resolve();
const rememberedDevices = new Map();
const approvedDevices = new Map();
const deniedModels = new Set();
const detachedDevices = new WeakSet();
let autoReconnectEnabled = false;
const android = createAndroidPrinter("usb", () => snapshot, update);
let snapshot = {
  supported: Boolean(android) || typeof usb?.requestDevice === "function",
  status: "disconnected",
  model: null,
  deviceName: "",
  printing: false,
  error: "",
  reconnect: null,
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

function matchesRememberedDevice(device, model) {
  const remembered = rememberedDevices.get(model);
  if (!remembered || detachedDevices.has(device)) return false;
  const identity = deviceIdentity(device);
  if (identity.vendorId !== remembered.vendorId || identity.productId !== remembered.productId) return false;
  if (remembered.serialNumber) return identity.serialNumber === remembered.serialNumber;
  return !identity.serialNumber && identity.productName === (remembered.productName ?? "");
}

function listApprovedDevices() {
  if (typeof usb.getDevices !== "function") return Promise.resolve([]);
  if (!deviceEnumeration) {
    deviceEnumeration = usb.getDevices().catch(() => []).finally(() => { deviceEnumeration = null; });
  }
  return deviceEnumeration;
}

function reportRestore(model, status) {
  if (model !== getSelectedUsbModel()) return;
  if (snapshot.reconnect?.model === model && snapshot.reconnect.status === status) return;
  update({ reconnect: { model, status } });
}

function saveRememberedDevice(model) {
  try {
    globalThis.localStorage?.setItem(profiles.get(model).selectionKey, JSON.stringify(rememberedDevices.get(model)));
  } catch {
    // Permission reuse is still available within the current session.
  }
}

function remember(device, model) {
  approvedDevices.set(model, device);
  rememberedDevices.set(model, { ...deviceIdentity(device), autoReconnect: true });
  saveRememberedDevice(model);
  reportRestore(model, "ready");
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
  closing = closeDevice(active.device);
  update({ status: "disconnected", model: null, deviceName: "", printing: false, error });
  return closing;
}

export function disconnectP83UsbPrinter({ pauseReconnect = false, model = connection?.model ?? getSelectedUsbModel() } = {}) {
  if (android) return android.disconnect(pauseReconnect);
  const remembered = rememberedDevices.get(model);
  if (pauseReconnect && remembered) {
    remembered.autoReconnect = false;
    saveRememberedDevice(model);
    reportRestore(model, "paused");
  }
  if (connection) return release(connection);
  if (snapshot.error) update({ error: "" });
  return closing;
}

export function connectP83UsbPrinter(model = "p83", { chooseDevice = false } = {}) {
  const profile = profiles.get(model);
  if (!profile) return Promise.resolve(false);
  if (android) return android.connect(model, chooseDevice);
  deniedModels.delete(model);
  return connectUsbPrinter(
    model,
    () => {
      const cached = approvedDevices.get(model);
      return !chooseDevice && cached && matchesRememberedDevice(cached, model)
        ? cached
        : usb.requestDevice({ filters: profile.filters });
    },
    chooseDevice,
  );
}

async function connectUsbPrinter(model, selectDevice, chooseDevice = false) {
  if (!snapshot.supported) {
    update({ error: unavailable });
    return false;
  }
  if (connectionAttempt) return connection?.model === model ? connectionAttempt : false;
  if (snapshot.printing) return false;
  if (!chooseDevice && snapshot.status === "connected" && connection?.model === model && connection.device?.opened) return true;
  if (connection) release(connection);

  const attempt = openUsbPrinter(model, selectDevice);
  connectionAttempt = attempt;
  try {
    return await attempt;
  } finally {
    connectionAttempt = null;
  }
}

async function openUsbPrinter(model, selectDevice) {
  const active = { model, device: null, endpoint: null };
  connection = active;
  update({ status: "connecting", model, error: "" });
  let step = "choose";
  try {
    // Call the chooser before any await so the button click still grants user activation.
    const device = await selectDevice();
    if (connection !== active) return false;
    const settings = findPrinterInterface(device);
    if (!settings) {
      await release(active, "У выбранного устройства нет совместимого USB-интерфейса принтера.");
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
    if (model === "p83" && !isP83(name)) {
      if (approvedDevices.get(model) === device) approvedDevices.delete(model);
      const message = name
        ? `Chrome подключил «${name}». В списке USB выберите Xprinter P83.`
        : "Подключённое по USB устройство не сообщило модель. Проверьте, что выбран P83.";
      await release(active, message);
      return false;
    }
    if (model === "usb-escpos" && (isP83(name) || isP83(device.productName || ""))) {
      if (approvedDevices.get(model) === device) approvedDevices.delete(model);
      await release(active, "Обнаружен Xprinter P83. Выберите для него профиль P83 с подключением по USB.");
      return false;
    }
    active.endpoint = output.endpointNumber;
    remember(device, model);
    update({ status: "connected", deviceName: name || profiles.get(model).fallbackName });
    return true;
  } catch (error) {
    if (active.device === approvedDevices.get(model)) approvedDevices.delete(model);
    let message = "Не удалось подключиться к принтеру. Проверьте кабель и попробуйте снова.";
    if (step === "choose" && error?.name === "NotFoundError") {
      message = "USB-принтер не выбран. Если его нет в списке, проверьте кабель передачи данных и режим USB OTG на телефоне.";
    } else if (error?.name === "SecurityError" || error?.name === "NotAllowedError" || step === "open" && error?.name === "AccessDeniedError") {
      if (connection === active) {
        deniedModels.add(model);
        reportRestore(model, "permission-denied");
      }
      message = "Chrome не получил доступ к USB. Разрешите подключение в окне Android и повторите.";
    } else if (step === "claim") {
      message = "USB-интерфейс принтера недоступен. Закройте другие программы печати и переподключите кабель.";
    }
    await release(active, message);
    return false;
  } finally {
    if (connection !== active) await closeDevice(active.device);
  }
}

function getSelectedUsbModel() {
  const { printer, transport } = getReceiptExportSettings();
  if (printer === "usb-escpos") return printer;
  return printer === "p83" && transport === "usb" ? printer : null;
}

function canRestoreUsbPrinter(model) {
  const remembered = rememberedDevices.get(model);
  return autoReconnectEnabled && snapshot.supported && model && getSelectedUsbModel() === model &&
    remembered && remembered.autoReconnect !== false && !deniedModels.has(model) && !globalThis.document?.hidden;
}

export async function restoreP83UsbPrinter(connectedDevice) {
  const model = getSelectedUsbModel();
  if (!autoReconnectEnabled || !snapshot.supported || !model || globalThis.document?.hidden) return false;
  if (android) return android.restore(model);
  if (snapshot.status === "connected" && connection?.model === model && connection.device?.opened) {
    reportRestore(model, "ready");
    return true;
  }
  const remembered = rememberedDevices.get(model);
  if (!remembered) {
    reportRestore(model, "unconfigured");
    return false;
  }
  if (remembered.autoReconnect === false || deniedModels.has(model)) {
    reportRestore(model, deniedModels.has(model) ? "permission-denied" : "paused");
    return false;
  }
  if (!canRestoreUsbPrinter(model)) return false;
  if (connectionAttempt && !connection) await connectionAttempt;
  if (!canRestoreUsbPrinter(model)) return false;
  if (connectionAttempt) return connection?.model === model ? connectionAttempt : false;
  if (snapshot.status === "connected" && connection?.model === model && connection.device?.opened) return true;

  const devices = await listApprovedDevices();
  if (!canRestoreUsbPrinter(model) || rememberedDevices.get(model) !== remembered) return false;
  if (connectionAttempt) return connection?.model === model ? connectionAttempt : false;
  const matches = devices.filter(device => matchesRememberedDevice(device, model));
  // A connect event is only dispatched for permitted devices. Its USBDevice may
  // arrive before a fresh enumeration reflects the reattachment.
  const device = matches.length === 1 ? matches[0]
    : matches.length === 0 && connectedDevice && matchesRememberedDevice(connectedDevice, model) ? connectedDevice
      : null;
  reportRestore(model, "waiting");
  if (!device) return false;
  approvedDevices.set(model, device);
  return connectUsbPrinter(model, () => device);
}

export function setP83UsbAutoReconnect(enabled) {
  autoReconnectEnabled = enabled;
  if (enabled) void restoreP83UsbPrinter();
  // An idle connection belongs to the terminal and can be reused on the next login.
  else if (snapshot.printing || snapshot.status === "connecting") void disconnectP83UsbPrinter();
}

export async function sendP83UsbPrinterData(data, model = "p83") {
  if (android) return android.send(data, model);
  const active = connection;
  if (active?.model !== model || !active.device?.opened || active.endpoint == null) {
    throw new Error("Сначала подключите принтер по USB.");
  }
  if (snapshot.printing) throw new Error("Дождитесь завершения предыдущей отправки.");
  const frames = model === "usb-escpos" && data instanceof Uint8Array ? [data] : data;
  if (!Array.isArray(frames) || !frames.length || frames.some(frame => !(frame instanceof Uint8Array) || !frame.length)) {
    throw new Error("Не удалось подготовить чек к печати.");
  }

  update({ printing: true, error: "" });
  try {
    for (const frame of frames) {
      // USB bulk carries the ESC/POS byte stream in order; keep large bitmaps within common transfer limits.
      const step = model === "usb-escpos" ? 16_384 : frame.byteLength;
      for (let offset = 0; offset < frame.byteLength; offset += step) {
        if (connection !== active || !active.device.opened) throw new Error(interrupted);
        const chunk = frame.subarray(offset, offset + step);
        const result = await active.device.transferOut(active.endpoint, chunk);
        if (result.status !== "ok" || result.bytesWritten !== chunk.byteLength) throw new Error(interrupted);
      }
    }
    if (connection !== active || !active.device.opened) throw new Error(interrupted);
  } catch (error) {
    await release(active, interrupted);
    throw new Error(interrupted, { cause: error });
  } finally {
    if (connection === active) update({ printing: false });
  }
}

if (snapshot.supported && !android) {
  for (const [model, profile] of profiles) {
    try {
      const remembered = JSON.parse(globalThis.localStorage?.getItem(profile.selectionKey));
      if (remembered) rememberedDevices.set(model, remembered);
    } catch {
      // A previous selection is optional.
    }
  }
  if (rememberedDevices.size) {
    listApprovedDevices().then(devices => {
      for (const model of rememberedDevices.keys()) {
        const matches = devices.filter(device => matchesRememberedDevice(device, model));
        if (!approvedDevices.has(model) && matches.length === 1) approvedDevices.set(model, matches[0]);
      }
    }).catch(() => {});
  }
  usb.addEventListener("connect", ({ device }) => {
    detachedDevices.delete(device);
    for (const model of rememberedDevices.keys()) {
      if (matchesRememberedDevice(device, model)) deniedModels.delete(model);
    }
    if (matchesRememberedDevice(device, getSelectedUsbModel())) void restoreP83UsbPrinter(device);
  });
  usb.addEventListener("disconnect", ({ device }) => {
    detachedDevices.add(device);
    for (const [model, approved] of approvedDevices) {
      if (approved === device) approvedDevices.delete(model);
    }
    if (connection?.device === device) {
      reportRestore(connection.model, "waiting");
      release(connection, snapshot.printing ? interrupted : "Кабель принтера отключён.");
    }
  });
}

if (snapshot.supported) {
  globalThis.document?.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    const model = android && autoReconnectEnabled && getSelectedUsbModel();
    if (model) void android.restore(model, true);
    else void restoreP83UsbPrinter();
  });
}
