// OkvionNative is injected only into the local Android app by WebViewCompat.
export const isNativeApp = () => typeof window !== 'undefined' && typeof window.OkvionNative?.postMessage === 'function';

let sequence = 0;
const pending = new Map();

function receiveResult(event) {
  let message;
  try { message = JSON.parse(event.data); } catch { return; }
  const done = pending.get(message?.id);
  if (!done) return;
  pending.delete(message.id);
  clearTimeout(done.timer);
  done.resolve(message);
}

export function nativeRequest(payload) {
  return new Promise((resolve, reject) => {
    if (!isNativeApp()) return reject(new Error('Функция Android недоступна.'));
    const bridge = window.OkvionNative;
    bridge.onmessage = receiveResult;
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Нет ответа от Android. Проверьте состояние операции.'));
    }, payload.action === 'save' || payload.action === 'connect' ? 180000 : 60000);
    pending.set(id, { resolve, timer });
    try { bridge.postMessage(JSON.stringify({ ...payload, id })); }
    catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  });
}

function reportFailure(error) {
  window.notify?.(error.message || 'Не удалось выполнить операцию на Android.', 'error');
}

export function printNative(html = '') {
  nativeRequest({action: 'systemPrint', html}).then(result => {
    if (!result.ok) throw new Error(result.error);
  }).catch(reportFailure);
}

export function saveNative(blob, filename) {
  const reader = new FileReader();
  reader.onload = () => {
    const data = String(reader.result).split(',')[1];
    nativeRequest({ action: 'save', filename, data }).then(result => {
      if (!result.ok && !result.cancelled) throw new Error(result.error);
    }).catch(reportFailure);
  };
  reader.onerror = () => reportFailure(reader.error);
  reader.readAsDataURL(blob);
}
