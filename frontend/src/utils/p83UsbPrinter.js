import { useSyncExternalStore } from "react";
import { createAndroidPrinter } from "./androidPrinter.js";
import { getReceiptExportSettings } from "./receiptExport.js";
import { printerIO } from "./printerTimeout.js";
import { p83Model } from "./printerModel.js";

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
let restoreGeneration = 0;
const android = createAndroidPrinter("usb", () => snapshot, update);
let snapshot = {
  supported: Boolean(android) || typeof usb?.requestDevice === "function",
  status: "disconnected",
  model: null,
  deviceId: "",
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
    deviceEnumeration = printerIO(Promise.resolve().then(() => usb.getDevices()))
      .finally(() => { deviceEnumeration = null; });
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

function markAmbiguous(model) {
  const saved = rememberedDevices.get(model);
  if (!saved || saved.ambiguous) return;
  saved.ambiguous = true;
  saveRememberedDevice(model);
}

function remember(device, model, manual) {
  // Device names are not unique. Bind auto-print to this particular selection
  // without exposing the USB serial number in the point's print settings.
  const saved = rememberedDevices.get(model);
  const matches = matchesRememberedDevice(device, model);
  const ambiguous = matches && saved.ambiguous === true;
  const same = matches && (approvedDevices.get(model) === device || (!ambiguous && (!manual || saved.serialNumber)));
  const deviceId = same && typeof saved.deviceId === "string" && saved.deviceId
    ? saved.deviceId : crypto.randomUUID?.() || crypto.getRandomValues(new Uint32Array(4)).join("-");
  approvedDevices.set(model, device);
  rememberedDevices.set(model, { ...deviceIdentity(device), deviceId, ambiguous, autoReconnect: true });
  saveRememberedDevice(model);
  reportRestore(model, "ready");
  return deviceId;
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

const escPos = /\bESC[ /_-]*POS\b/i;
const receiptModel = /receipt|чеков|(?:^|[^a-z0-9])(?:POS(?:printer|[^a-z]|$)|TM[ _-]?[TMP]\d|(?:thermal|mobile|bt|bluetooth)[ _-]?printer|(?:XP|Xprinter|GP|MTP|PT|RPP?|ZJ|HPRT|Thermal)[ _-]?(?:58|80))/i;
const otherModel = /label|этикет|laserjet|laserwriter|officejet|deskjet|inkjet|pixma|ecotank|лазерн|струйн/i;
const otherCommands = /\b(?:PCL|POSTSCRIPT|PDF|ZPL|EPL|TSPL|CPCL|IPP|PWG)/i;

async function identifyPrinter(device, settings) {
  const { configurationIndex, usbInterface, alternate } = settings;
  // IEEE 1284 identifies P83 models whose USB product string is only "USB Composite Device".
  const result = await printerIO(device.controlTransferIn({
    requestType: "class",
    recipient: "interface",
    request: 0,
    value: configurationIndex,
    index: (usbInterface.interfaceNumber << 8) | alternate.alternateSetting,
  }, 1024), { timeout: 2500 }).catch(() => null);
  const data = result?.status === "ok" && result.data;
  // Skip the binary length prefix when present. Some printers return plain text.
  const raw = data ? new TextDecoder().decode(data) : "";
  const descriptor = (raw.charCodeAt(0) < 32 ? raw.slice(2) : raw).replaceAll("\u0000", "");
  const model = descriptor.match(/(?:^|;)\s*(?:MDL|MODEL)\s*:\s*([^;]+)/i)?.[1]?.trim();
  const commands = descriptor.match(/(?:^|;)\s*(?:CMD|COMMAND SET)\s*:\s*([^;]+)/i)?.[1] || "";
  const names = [model, device.productName].filter(Boolean);
  const p83 = names.find(p83Model);
  if (p83) return { name: p83, profile: "p83" };
  // USB class 7 alone does not distinguish an office or label printer from a receipt printer.
  const receiptName = names.find(name => escPos.test(name) || receiptModel.test(name));
  const name = receiptName || names[0] || "";
  if (escPos.test(commands)) return { name, profile: "usb-escpos" };
  if (otherCommands.test(commands) || names.some(n => otherModel.test(n) || otherCommands.test(n))) return { name, incompatible: true };
  return { name, profile: receiptName ? "usb-escpos" : null };
}

async function closeDevice(device) {
  if (device?.opened) await printerIO(device.close(), { timeout: 2500 }).catch(() => {});
}

function release(active, error = "") {
  if (connection !== active) return closing;
  connection = null;
  closing = closeDevice(active.device);
  update({ status: "disconnected", model: null, deviceId: "", deviceName: "", printing: false, error });
  return closing;
}

export function disconnectP83UsbPrinter({ pauseReconnect = false, model = connection?.model ?? getSelectedUsbModel() } = {}) {
  if (android) return android.disconnect(pauseReconnect);
  restoreGeneration++;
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
  restoreGeneration++;
  deniedModels.delete(model);
  return connectUsbPrinter(
    model,
    () => {
      const cached = approvedDevices.get(model);
      return !chooseDevice && cached && matchesRememberedDevice(cached, model)
        ? cached
        : usb.requestDevice({ filters: profile.filters });
    },
    { chooseDevice, manual: true },
  );
}

export function connectAutoUsbPrinter() {
  if (android) return android.connect("auto", true);
  restoreGeneration++;
  // P83 filters also include the standard printer interface on generic USB devices.
  return connectUsbPrinter("auto", () => usb.requestDevice({ filters: profiles.get("p83").filters }),
    { chooseDevice: true, manual: true });
}

async function connectUsbPrinter(model, selectDevice, { chooseDevice = false, manual = false } = {}) {
  if (!snapshot.supported) {
    update({ error: unavailable });
    return false;
  }
  if (connectionAttempt) return connectionAttempt.model === model ? connectionAttempt.promise : false;
  if (snapshot.printing) return false;
  if (!chooseDevice && snapshot.status === "connected" && connection?.model === model && connection.device?.opened) return true;
  const attempt = openUsbPrinter(model, selectDevice, manual);
  connectionAttempt = { model, promise: attempt, manual };
  try {
    return await attempt;
  } finally {
    connectionAttempt = null;
  }
}

async function openUsbPrinter(model, selectDevice, manual) {
  const automatic = model === "auto";
  const active = { model, device: null, endpoint: null };
  // Keep the existing handle until the candidate has passed all checks.
  if (connection && !connection.device?.opened) release(connection);
  const previous = connection;
  if (!previous) connection = active;
  const current = () => connection === (previous ?? active);
  const fail = async message => {
    if (!current()) return false;
    if (previous?.device.opened) update({ status: "connected", model: previous.model, error: message });
    else await release(connection, message);
    return false;
  };
  update({ status: "connecting", model: automatic ? null : model, error: "" });
  let step = "choose";
  try {
    // Call the chooser before any await so the button click still grants user activation.
    const device = await selectDevice();
    if (!current()) return false;
    if (previous?.device === device) {
      if (!automatic && model !== previous.model) return await fail("Этот принтер уже подключён в другом режиме.");
      const deviceId = remember(device, previous.model, manual);
      update({ status: "connected", model: previous.model, deviceId });
      return true;
    }
    const settings = findPrinterInterface(device);
    if (!settings) return await fail("У выбранного устройства нет совместимого USB-интерфейса принтера.");

    await closing;
    if (!current()) return false;
    active.device = device;
    step = "open";
    await printerIO(device.open(), {
      onLate: () => connection?.device !== device && closeDevice(device),
    });
    if (!current()) return false;
    const { configuration, usbInterface, alternate, output } = settings;
    step = "claim";
    if (device.configuration?.configurationValue !== configuration.configurationValue) {
      await printerIO(device.selectConfiguration(configuration.configurationValue));
    }
    if (!current()) return false;
    await printerIO(device.claimInterface(usbInterface.interfaceNumber));
    if (!current()) return false;
    if (usbInterface.alternate.alternateSetting !== alternate.alternateSetting) {
      await printerIO(device.selectAlternateInterface(usbInterface.interfaceNumber, alternate.alternateSetting));
    }
    if (!current()) return false;
    step = "identify";
    const { name, profile, incompatible } = await identifyPrinter(device, settings);
    if (!current()) return false;
    if (!device.opened || detachedDevices.has(device)) return await fail("Кабель принтера отключён.");
    if (incompatible || (automatic && !profile)) {
      const label = name ? `«${name}»` : "Устройство";
      return await fail(incompatible
        ? `${label} использует другой формат печати. Выберите системную печать или приложение производителя.`
        : `Не удалось определить режим для ${name ? label : "USB-принтера"}. Если он поддерживает ESC/POS, откройте «Другие способы» → «Режим печати» → «ESC/POS · USB».`);
    }
    if (automatic) model = profile;
    if (model === "p83" && profile !== "p83") {
      if (approvedDevices.get(model) === device) approvedDevices.delete(model);
      return await fail(name
        ? `Chrome подключил «${name}». В списке USB выберите Xprinter P83.`
        : "Подключённое по USB устройство не сообщило модель. Проверьте, что выбран P83.");
    }
    if (model === "usb-escpos" && profile === "p83") {
      if (approvedDevices.get(model) === device) approvedDevices.delete(model);
      return await fail("Обнаружен Xprinter P83. Выберите для него профиль P83 с подключением по USB.");
    }
    active.model = model;
    active.endpoint = output.endpointNumber;
    deniedModels.delete(model);
    const deviceId = remember(device, model, manual);
    connection = active;
    if (previous) closing = closeDevice(previous.device);
    update({ status: "connected", model, deviceId, deviceName: name || profiles.get(model).fallbackName,
      reconnect: { model, status: "ready" } });
    return true;
  } catch (error) {
    if (active.device === approvedDevices.get(model)) approvedDevices.delete(model);
    let message = "Не удалось подключиться к принтеру. Проверьте кабель и попробуйте снова.";
    if (step === "choose" && (error?.name === "NotFoundError" || error?.name === "AbortError")) {
      message = "";
    } else if (error?.name === "SecurityError" || error?.name === "NotAllowedError" || step === "open" && error?.name === "AccessDeniedError") {
      if (!automatic && connection === active) {
        deniedModels.add(model);
        reportRestore(model, "permission-denied");
      }
      message = "Нет доступа к USB. Разрешите подключение в системном окне и повторите.";
    } else if (step === "claim") {
      message = "USB-интерфейс принтера недоступен. Закройте другие программы печати и переподключите кабель.";
    }
    return await fail(message);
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
  if (connectionAttempt?.manual) return false;
  if (snapshot.status === "connected" && connection?.model === model) {
    if (connection.device?.opened) {
      reportRestore(model, "ready");
      return true;
    }
    // A sleeping tab may miss the disconnect event.
    release(connection, snapshot.printing ? interrupted : "Кабель принтера отключён.");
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
  const generation = restoreGeneration;
  const current = () => generation === restoreGeneration && canRestoreUsbPrinter(model)
    && rememberedDevices.get(model) === remembered;
  if (connectionAttempt && !connection) await connectionAttempt.promise;
  if (!current()) return false;
  if (connectionAttempt) return connection?.model === model ? connectionAttempt.promise : false;
  if (snapshot.status === "connected" && connection?.model === model && connection.device?.opened) return true;

  let devices;
  try {
    devices = await listApprovedDevices();
  } catch (error) {
    if (!current()) return false;
    if (error?.name === "SecurityError" || error?.name === "NotAllowedError") {
      deniedModels.add(model);
      approvedDevices.delete(model);
      reportRestore(model, "permission-denied");
    } else reportRestore(model, "waiting");
    return false;
  }
  if (!current()) return false;
  if (connectionAttempt) return connection?.model === model ? connectionAttempt.promise : false;
  const matches = new Set(devices.filter(device => matchesRememberedDevice(device, model)));
  // A connect event is only dispatched for permitted devices. Its USBDevice may
  // arrive before a fresh enumeration reflects the reattachment.
  if (connectedDevice && matchesRememberedDevice(connectedDevice, model)) matches.add(connectedDevice);
  if (!matches.size) {
    approvedDevices.delete(model);
    reportRestore(model, "waiting");
    return false;
  }
  // Once two printers shared this descriptor, unplugging one must never redirect
  // future jobs to the other. Only a choice made in this tab distinguishes them.
  if (matches.size > 1) markAmbiguous(model);
  const device = remembered.ambiguous ? approvedDevices.get(model) : matches.values().next().value;
  if (!matches.has(device)) {
    approvedDevices.delete(model);
    reportRestore(model, "ambiguous");
    return false;
  }
  reportRestore(model, "waiting");
  return connectUsbPrinter(model, () => device);
}

export function setP83UsbAutoReconnect(enabled) {
  if (!enabled) restoreGeneration++;
  autoReconnectEnabled = enabled;
  if (enabled) void restoreP83UsbPrinter();
  // An idle connection belongs to the terminal and can be reused on the next login.
  else if (snapshot.printing || snapshot.status === "connecting") void disconnectP83UsbPrinter();
}

export async function sendP83UsbPrinterData(data, model = "p83") {
  if (android) return android.send(data, model);
  const active = connection;
  if (snapshot.status === "connecting") throw new Error("Дождитесь подключения принтера.");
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
        const result = await printerIO(active.device.transferOut(active.endpoint, chunk));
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
  usb.addEventListener("connect", ({ device }) => {
    detachedDevices.delete(device);
    if (connection?.device?.opened && connection.device !== device && matchesRememberedDevice(device, connection.model)) {
      markAmbiguous(connection.model);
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
  android?.onChange(() => autoReconnectEnabled && getSelectedUsbModel());
  globalThis.document?.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    const model = android && autoReconnectEnabled && getSelectedUsbModel();
    if (model) void android.restore(model, true);
    else void restoreP83UsbPrinter();
  });
}
