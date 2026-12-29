import { get, post, workspaceAccountId } from "../api.js";

const path = "/receipts/station";
const requestOptions = { timeoutMs: 5000, cache: "no-store" };
const uncertain = "Станция не подтвердила печать. Проверьте ленту перед повтором.";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export function printerId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
}

export async function stationOnline() {
  const result = await get(path, requestOptions);
  if (!result?.online) throw new Error("Станция не в сети. Откройте Okvion на устройстве с принтером.");
  return typeof result.printerName === "string" ? result.printerName : "";
}

export async function printAtStation({ saleId = 0, test = false, automatic = false }) {
  const point = workspaceAccountId();
  const requestId = automatic ? `auto-${saleId}` : printerId();
  const body = { saleId, test, requestId };
  let job;
  try {
    job = await post(path + "/jobs", body, requestOptions);
  } catch (error) {
    if (error.status && error.status < 500) throw error;
    // A lost response can conceal an accepted job. Reuse its idempotency key.
    if (point !== workspaceAccountId()) throw new Error(uncertain, { cause: error });
    job = await post(path + "/jobs", body, requestOptions).catch(() => { throw new Error(uncertain); });
  }
  const deadline = Date.now() + 35000;
  while (job?.id && ["queued", "claimed"].includes(job.status) && Date.now() < deadline) {
    await pause(job.status === "queued" ? 650 : 1000);
    if (point !== workspaceAccountId()) throw new Error(uncertain);
    try {
      job = await get(`${path}/jobs/${job.id}`, requestOptions);
    } catch (error) {
      if (error.status && error.status < 500) throw new Error(uncertain, { cause: error });
    }
  }
  if (job?.status === "sent") return;
  if (job?.status === "expired") throw new Error("Станция не забрала чек вовремя. Проверьте подключение и повторите печать.");
  if (job?.status === "failed") throw new Error("Станция не смогла отправить чек. Проверьте принтер.");
  throw new Error(uncertain);
}

export async function pollStation(stationId, canPrint, send, printerName) {
  const point = workspaceAccountId();
  const response = await post(path + "/poll", { stationId, ready: true, printerName }, requestOptions);
  if (!response?.online) throw new Error("Станция печати недоступна.");
  const job = response.job;
  if (!job || point !== workspaceAccountId()) return;
  let status = "failed";
  let failure;
  if (canPrint() && (job.test || job.receipt?.saleId === job.saleId)) {
    try {
      const report = await send(job);
      status = report?.idleConfirmed === false ? "unknown" : "sent";
    } catch (error) {
      // The printer may have consumed some or all bytes before the connection dropped.
      status = "unknown";
      failure = error;
    }
  }
  if (point !== workspaceAccountId()) return;
  const finish = () => post(`${path}/jobs/${job.id}/finish`, { stationId, status }, requestOptions);
  try {
    await finish();
  } catch (error) {
    if (error.status || point !== workspaceAccountId()) throw error;
    await finish();
  }
  if (failure) throw failure;
}

export function releaseStation(stationId, dataAccountId) {
  // On a point switch the selected account has already changed. Release
  // only the previous station. Its lease also expires if this request is lost.
  return post(path + "/poll", { stationId, ready: false }, { ...requestOptions, dataAccountId, keepalive: true }).catch(() => {});
}

export function stationHeartbeat(stationId) {
  return post(path + "/poll", { stationId, ready: true, heartbeatOnly: true }, requestOptions);
}
