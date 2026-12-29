import { isNativeApp, nativeRequest } from "./nativeTools.js";
import { getReceiptExportSettings, printerBoundElsewhere, printerConflictMessage } from "./receiptExport.js";

// Both transports share one Android picker. Resuming from a permission dialog
// must not start a parallel restore of the old transport.
let choosing = false;

// Keep one native job even for an XLife USB receipt made of many packets.
function encodeJob(data) {
  const frames = Array.isArray(data) ? data : [data];
  if (!frames.length || frames.some(frame => !(frame instanceof Uint8Array) || !frame.length)) {
    throw new Error("Не удалось подготовить чек к печати.");
  }
  const parts = [];
  for (const frame of frames) {
    for (let i = 0; i < frame.length; i += 8192) {
      parts.push(String.fromCharCode(...frame.subarray(i, i + 8192)));
    }
  }
  return btoa(parts.join(""));
}

export function createAndroidPrinter(transport, getSnapshot, update) {
  if (!isNativeApp()) return null;
  const key = "okvion.nativePrinter." + transport;
  const memory = new Map();
  const storageKey = point => point ? key + "." + point : key;
  const savedChoice = point => {
    const name = storageKey(point);
    try { return globalThis.localStorage?.getItem(name) ?? memory.get(name); }
    catch { return memory.get(name); }
  };
  const remember = (point, value) => {
    const name = storageKey(point);
    memory.set(name, value);
    try { globalThis.localStorage?.setItem(name, value); } catch { /* Session only. */ }
  };
  let attempt = null;
  let writing = null;
  let closing = null;
  let unpaired;
  let recheck = null;
  let generation = 0;
  const idle = { status: "disconnected", model: null, deviceName: "", deviceId: "", printing: false, error: "" };

  function getRestoreState(model) {
    const settings = getReceiptExportSettings();
    const saved = savedChoice(settings.pointId);
    const reconnect = getSnapshot().reconnect;
    return {
      remembered: unpaired !== settings.deviceId && saved !== "paused" && (settings.pointId
        ? settings.printer === model && settings.transport === transport && !!settings.deviceId
        : saved === model),
      paused: saved === "paused",
      needsPermission: reconnect?.model === model && reconnect.status === "permission-denied",
    };
  }

  function onChange(selectedModel) {
    const refresh = () => {
      const model = selectedModel();
      if (!model || globalThis.document?.hidden || closing) return;
      if (writing) recheck = refresh;
      else void connect(model, true, true);
    };
    // The local WebView posts a transport hint only, never receipt data or a device ID.
    const listener = event => {
      if (event.data === "okvion-printer-change:" + transport) refresh();
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }

  function connect(model, chooseDevice = false, restore = false) {
    const settings = getReceiptExportSettings();
    const { pointId, deviceId } = settings;
    const saved = savedChoice(pointId);
    if (closing || (restore && (choosing || unpaired === deviceId || saved === "paused" ||
        settings.printer !== model || settings.transport !== transport ||
        (pointId && !deviceId) || printerBoundElsewhere(transport, deviceId)))) return Promise.resolve(false);
    if (attempt) {
      // Automatic printing must never wait for the operator to choose a new destination.
      if (restore && !attempt.restore) return Promise.resolve(false);
      return attempt.model === model && attempt.pointId === pointId && attempt.deviceId === deviceId
        ? attempt.promise : Promise.resolve(false);
    }
    const previous = getSnapshot();
    if (previous.printing || choosing) return Promise.resolve(false);
    if (!chooseDevice && previous.status === "connected" && previous.model === model &&
        (deviceId ? previous.deviceId === deviceId : !pointId)) return Promise.resolve(true);
    const token = ++generation;
    if (!restore) choosing = true;
    update({ status: "connecting", model, error: "" });
    const promise = nativeRequest({ action: restore ? "restore" : "connect", transport, model, ...(restore && { deviceId }) })
      .then(async result => {
        if (token !== generation) return false;
        const current = getReceiptExportSettings();
        const changed = pointId !== current.pointId || (restore && (deviceId !== current.deviceId ||
          current.transport !== transport || current.printer !== model));
        if (changed || (result.ok && result.connected && ((restore && deviceId && result.deviceId !== deviceId) ||
            printerBoundElsewhere(transport, result.deviceId)))) {
          // Also guard older native bridges which restore the last device of
          // this transport instead of looking it up by the requested ID.
          if (result.connected) await nativeRequest({ action: "disconnect", transport, forget: false });
          if (token !== generation) return false;
          if (restore && !changed) unpaired = deviceId;
          const error = printerBoundElsewhere(transport, result.deviceId) ? printerConflictMessage
            : "Принтер не соответствует выбранной точке. Подключите его заново.";
          update({ ...idle, reconnect: null, error: changed ? "" : error });
          return false;
        }
        if (!result.ok || !result.connected) {
          if (result.cancelled) {
            update(previous.status === "connected" && !result.connected ? { ...idle, reconnect: null } : { ...previous, error: "" });
            return false;
          }
          const error = restore && !saved && !deviceId && result.reconnect === "unpaired" ? "" : result.error || "Принтер не подключён.";
          if (result.reconnect === "unpaired") unpaired = deviceId;
          if (result.connected && previous.status === "connected") update({ ...previous, error });
          else update({ ...idle, error, reconnect: { model, status: result.reconnect || "waiting" } });
          return false;
        }
        const detected = result.model || model;
        const compatible = transport === "usb" ? ["usb-escpos", "p83"].includes(detected) : detected === "system";
        if (!compatible || (model !== "auto" && detected !== model) || !result.deviceId) {
          update({ ...idle, reconnect: null, error: "Не удалось определить принтер. Выберите режим печати вручную." });
          return false;
        }
        unpaired = undefined;
        remember(pointId, detected);
        update({
          status: "connected", model: detected, deviceName: result.name || "", deviceId: result.deviceId,
          error: "", reconnect: { model: detected, status: "ready" },
        });
        return true;
      })
      .catch(error => {
        if (token === generation) update({ ...idle, error: error.message || "Принтер не ответил." });
        return false;
      })
      .finally(() => {
        if (!restore) choosing = false;
        if (token === generation) attempt = null;
      });
    attempt = { model, promise, restore, pointId, deviceId };
    return promise;
  }

  async function disconnect(pauseReconnect) {
    if (closing) return closing;
    const active = getSnapshot();
    const { pointId } = getReceiptExportSettings();
    const model = active.model || active.reconnect?.model || savedChoice(pointId);
    if (pauseReconnect) remember(pointId, "paused");
    const token = ++generation;
    const previous = attempt?.promise || writing;
    attempt = null;
    recheck = null;
    update({ ...idle, reconnect: pauseReconnect ? { model, status: "paused" } : null });
    if (!pauseReconnect && active.status === "disconnected") return;
    // Android accepts a single operation. Wait until it can actually release the handle.
    closing = Promise.resolve(previous).catch(() => {}).then(() =>
      nativeRequest({ action: "disconnect", transport, forget: Boolean(pauseReconnect) })
    );
    try {
      const result = await closing;
      if (token === generation && !result.ok) update({ error: result.error || "Не удалось отключить принтер." });
    } catch (error) {
      if (token === generation) update({ error: error.message });
    } finally {
      closing = null;
    }
  }

  async function send(bytes, model) {
    if (choosing) throw new Error("Сначала завершите выбор принтера.");
    const current = getSnapshot();
    if (current.status !== "connected" || current.model !== model) {
      throw new Error("Подключите выбранный принтер перед печатью.");
    }
    const settings = getReceiptExportSettings();
    if ((settings.pointId || settings.deviceId) && (settings.transport !== transport || settings.printer !== model ||
        settings.deviceId !== current.deviceId || printerBoundElsewhere(transport, current.deviceId))) {
      throw new Error("Принтер не совпадает с привязкой точки. Чек не отправлен.");
    }
    if (current.printing) throw new Error("Дождитесь завершения предыдущей отправки.");
    const data = encodeJob(bytes);
    const token = generation;
    update({ printing: true, error: "" });
    try {
      writing = nativeRequest({ action: "print", transport, model, data, deviceId: current.deviceId });
      const result = await writing;
      if (token !== generation) throw new Error("Принтер отключён. Проверьте ленту перед повтором.");
      if (!result.ok) {
        const error = result.error || "Печать не подтверждена. Проверьте ленту перед повтором.";
        update({ ...(result.connected ? current : idle), error, reconnect: { model, status: result.reconnect || "waiting" } });
        throw new Error(error);
      }
      update(result.connected ? { printing: false, deviceName: result.name || current.deviceName } : idle);
    } catch (error) {
      // On timeout the printer may have received the job. Never resend it automatically.
      if (token === generation && getSnapshot().printing) update({ ...idle, error: error.message });
      throw error;
    } finally {
      writing = null;
      const refresh = recheck;
      recheck = null;
      if (token === generation && getSnapshot().status === "connected") refresh?.();
    }
  }

  return { connect, disconnect, send, onChange, getRestoreState, restore: (model, refresh = false) => connect(model, refresh, true) };
}
