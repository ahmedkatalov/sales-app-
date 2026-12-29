import { getReceiptExportSettings, printerBoundElsewhere } from "./receiptExport.js";

// Keep the opaque ID of a browser handle even when switching to another
// point. Neither a COM port nor a serial-less USB device has a unique name.
const ids = new WeakMap();

export function localPrinterIdentity(baseKey, transport) {
  const cached = new Map();
  const handles = new Map();
  const key = () => {
    const { pointId } = getReceiptExportSettings();
    return pointId ? baseKey + "." + pointId : baseKey;
  };

  function load(name) {
    try {
      return JSON.parse(globalThis.localStorage?.getItem(name) || "null") || cached.get(name);
    } catch { return cached.get(name); }
  }

  function save(record, device) {
    const name = key();
    cached.set(name, record);
    if (device) {
      handles.set(name, device);
      ids.set(device, record.deviceId);
    }
    try { globalThis.localStorage?.setItem(name, JSON.stringify(record)); }
    catch { /* The choice is available until the tab closes. */ }
  }

  function read() {
    const name = key();
    const saved = load(name);
    if (saved || name === baseKey) return saved;
    // Migrate only if the point already had this exact assignment.
    const { deviceId } = getReceiptExportSettings();
    const legacy = deviceId && load(baseKey);
    if (legacy?.deviceId === deviceId && !printerBoundElsewhere(transport, deviceId)) {
      save(legacy);
      return legacy;
    }
  }

  function matchesPoint(id, settings = getReceiptExportSettings()) {
    const { pointId, deviceId, bindingConflict } = settings;
    return !bindingConflict && (deviceId ? id === deviceId : !pointId);
  }

  // An opaque ID alone cannot recognise a fresh USBDevice after a reload.
  // Compare its descriptor with the active bindings of other points as well.
  function claimedElsewhere(matches) {
    const names = new Set([baseKey, ...cached.keys()]);
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const name = localStorage.key(i);
        if (name?.startsWith(baseKey + ".")) names.add(name);
      }
    } catch { /* Only in-memory selections are available. */ }
    names.delete(key());
    for (const name of names) {
      const record = load(name);
      if (record?.deviceId && matches(record) && printerBoundElsewhere(transport, record.deviceId)) return true;
    }
    return false;
  }

  function idFor(device, preferredId) {
    return ids.get(device) || preferredId || crypto.randomUUID?.() || crypto.getRandomValues(new Uint32Array(4)).join("-");
  }

  function forget(device) {
    for (const [name, handle] of handles) {
      if (handle === device) handles.delete(name);
    }
  }

  return { read, save, key, matchesPoint, claimedElsewhere, idFor, forget,
    handle: () => handles.get(key()), knownId: device => ids.get(device) };
}
