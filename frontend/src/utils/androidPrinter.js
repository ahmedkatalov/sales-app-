import { isNativeApp, nativeRequest } from "./nativeTools.js";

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
  let saved;
  try { saved = globalThis.localStorage?.getItem(key); } catch { /* Optional. */ }
  const remember = value => {
    saved = value;
    try { globalThis.localStorage?.setItem(key, value); } catch { /* Session only. */ }
  };
  let attempt = null;
  let generation = 0;
  const idle = { status: "disconnected", model: null, deviceName: "", printing: false, error: "" };

  function connect(model, chooseDevice = false, restore = false) {
    if (restore && (saved === "paused" || (saved && saved !== model))) return Promise.resolve(false);
    if (attempt) return attempt.model === model ? attempt.promise : Promise.resolve(false);
    const previous = getSnapshot();
    if (previous.printing) return Promise.resolve(false);
    if (!chooseDevice && previous.status === "connected" && previous.model === model) return Promise.resolve(true);
    const token = ++generation;
    update({ status: "connecting", model, error: "" });
    const promise = nativeRequest({ action: restore ? "restore" : "connect", transport })
      .then(result => {
        if (token !== generation) return false;
        if (!result.ok || !result.connected) {
          const error = restore && !saved ? "" : result.error || "Принтер не подключён.";
          // Cancelling the chooser can leave the old connection active.
          const state = result.connected && previous.status === "connected" ? previous : idle;
          update({ ...state, error });
          return false;
        }
        remember(model);
        update({ status: "connected", model, deviceName: result.name || "", error: "" });
        return true;
      })
      .catch(error => {
        if (token === generation) update({ ...idle, error: error.message || "Принтер не ответил." });
        return false;
      })
      .finally(() => { if (token === generation) attempt = null; });
    attempt = { model, promise };
    return promise;
  }

  async function disconnect(pauseReconnect) {
    if (pauseReconnect) remember("paused");
    const active = getSnapshot();
    const token = ++generation;
    attempt = null;
    update(idle);
    if (active.status === "disconnected") return;
    try {
      const result = await nativeRequest({ action: "disconnect", transport });
      if (token === generation && !result.ok) update({ error: result.error || "Не удалось отключить принтер." });
    } catch (error) {
      if (token === generation) update({ error: error.message });
    }
  }

  async function send(bytes, model) {
    const current = getSnapshot();
    if (current.status !== "connected" || current.model !== model) {
      throw new Error("Подключите выбранный принтер перед печатью.");
    }
    if (current.printing) throw new Error("Дождитесь завершения предыдущей отправки.");
    const data = encodeJob(bytes);
    const token = generation;
    update({ printing: true, error: "" });
    try {
      const result = await nativeRequest({ action: "print", transport, data });
      if (token !== generation) throw new Error("Принтер отключён. Проверьте ленту перед повтором.");
      if (!result.ok) {
        const error = result.error || "Печать не подтверждена. Проверьте ленту перед повтором.";
        update({ ...(result.connected ? current : idle), error });
        throw new Error(error);
      }
      update(result.connected ? { printing: false, deviceName: result.name || current.deviceName } : idle);
    } catch (error) {
      // On timeout the printer may have received the job. Never resend it automatically.
      if (token === generation && getSnapshot().printing) update({ ...idle, error: error.message });
      throw error;
    }
  }

  return { connect, disconnect, send, restore: (model, refresh = false) => connect(model, refresh, true) };
}
