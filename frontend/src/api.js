import { cashierTime, validCashierProfile } from "./utils/cashierClock.js";
import { cachedBusinessDay } from "./utils/businessDay.js";

// На проде frontend ходит через Nginx:
// https://okvionsales.ru/api
//
// В локальной разработке можешь запустить так:
// VITE_API_URL=http://localhost:3000 npm run dev
const API = import.meta.env?.VITE_API_URL || "/api";

export function getSession() {
  try {
    return JSON.parse(localStorage.getItem("sales_app_session") || "null");
  } catch {
    return null;
  }
}

function isFixedPointRole(role) {
  return role === "worker" || role === "branch_admin" || role === "workspace";
}

export function setSession(session) {
  localStorage.setItem("sales_app_session", JSON.stringify(session));

  if (session?.workspace) {
    localStorage.setItem("sales_app_workspace", JSON.stringify(session.workspace));
  } else if (session?.dataAccountId) {
    localStorage.setItem(
      "sales_app_workspace",
      JSON.stringify({
        id: session.defaultWorkspaceId || session.workspaceId,
        accountId: session.ownerAccountId || session.accountId,
        dataAccountId: session.dataAccountId,
        name: session.workspaceName || "Основная точка",
        isMain: !isFixedPointRole(session.role),
      })
    );
  }

  localStorage.removeItem("sales_app_profile");
  window.dispatchEvent(new Event("sales-workspace-change"));
  window.dispatchEvent(new Event("sales-profile-change"));
}

export function clearSession() {
  localStorage.removeItem("sales_app_session");
  localStorage.removeItem("sales_app_workspace");
  localStorage.removeItem("sales_app_profile");
  // На общей кассе при выходе удаляем и превью накладных в истории чата.
  // Старый формат группировал переписки только по компании.
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (key?.startsWith("sales_app_ai_chat_v2_") || key?.startsWith("sales_app_ai_operator_chat_")) {
      localStorage.removeItem(key);
    }
  }
}

export function getCurrentWorkspace() {
  try {
    return JSON.parse(localStorage.getItem("sales_app_workspace") || "null");
  } catch {
    return null;
  }
}

export function setCurrentWorkspace(workspace) {
  localStorage.setItem("sales_app_workspace", JSON.stringify(workspace));
  localStorage.removeItem("sales_app_profile");
  window.dispatchEvent(new Event("sales-workspace-change"));
  window.dispatchEvent(new Event("sales-profile-change"));
}

export function clearWorkspace() {
  localStorage.removeItem("sales_app_workspace");
  localStorage.removeItem("sales_app_profile");
  window.dispatchEvent(new Event("sales-workspace-change"));
  window.dispatchEvent(new Event("sales-profile-change"));
}

const cashierTimeKey = point => "sales_app_cashier_time_" + point;

export function getCashierTime(point) {
  return cashierTime(localStorage.getItem(cashierTimeKey(point)));
}

export function saveCashierTime(point, time) {
  localStorage.setItem(cashierTimeKey(point), cashierTime(time));
}

export function getCurrentProfile() {
  try {
    const p = JSON.parse(localStorage.getItem("sales_app_profile") || "null");
    if (!p) return null;
    const point = workspaceAccountId();
    if (!validCashierProfile(p, {
      point, user: getSession()?.id, resetTime: getCashierTime(point),
      utcOffsetMinutes: cachedBusinessDay(point)?.utcOffsetMinutes,
    })) {
      localStorage.removeItem("sales_app_profile");
      return null;
    }
    return p;
  } catch {
    return null;
  }
}

export function setCurrentProfile(profile) {
  if (!profile) {
    localStorage.removeItem("sales_app_profile");
  } else {
    localStorage.setItem("sales_app_profile", JSON.stringify({
      ...profile, selectedAt: Date.now(), selectedBy: getSession()?.id, pointId: workspaceAccountId(),
    }));
  }
  window.dispatchEvent(new Event("sales-profile-change"));
}

export function workspaceAccountId() {
  const workspace = getCurrentWorkspace();
  const session = getSession();

  return (
    workspace?.dataAccountId ||
    session?.dataAccountId ||
    workspace?.id ||
    session?.accountId ||
    null
  );
}

function ownerAccountId() {
  const session = getSession();
  return session?.ownerAccountId || session?.accountId || null;
}

function withParams(url, overrideDataId) {
  if (url.startsWith("/auth/")) return url;

  let id;
  let key = "accountId";

  if (url.startsWith("/workspaces") || url.startsWith("/workspace-users")) {
    id = ownerAccountId();
    key = "ownerAccountId";
  } else {
    // overrideDataId — точечное переопределение точки для одного запроса
    // (например, AI-чат пишет в выбранную точку, а не в текущую активную).
    id = overrideDataId || workspaceAccountId();
  }

  if (!id) return url;

  const divider = url.includes("?") ? "&" : "?";
  return `${url}${divider}${key}=${encodeURIComponent(id)}`;
}

function authHeaders() {
  const session = getSession();
  const workspace = getCurrentWorkspace();
  const headers = {};

  const token = session?.token;
  if (token) headers.Authorization = `Bearer ${token}`;

  const ownerId = session?.ownerAccountId || session?.accountId;
  const dataId = workspace?.dataAccountId || session?.dataAccountId;

  if (ownerId) headers["X-Owner-Account-ID"] = String(ownerId);
  if (dataId) headers["X-Data-Account-ID"] = String(dataId);

  return headers;
}

function withBody(url, body, overrideDataId) {
  if (url.startsWith("/auth/")) return body || {};

  if (url.startsWith("/workspaces") || url.startsWith("/workspace-users")) {
    return {
      ...(body || {}),
      ownerAccountId: ownerAccountId(),
      accountId: ownerAccountId(),
    };
  }

  const id = overrideDataId || workspaceAccountId();
  const cleanBody = body || {};

  return id
    ? {
        ...cleanBody,
        accountId: cleanBody.accountId || id,
      }
    : cleanBody;
}

async function request(url, options = {}) {
  const { timeoutMs, dataAccountId, ...fetchOptions } = options;
  // Запросы к ИИ (/ai/*) генерируются дольше — даём им до 90с, остальным 12с.
  const limitMs = timeoutMs ?? (url.startsWith("/ai/") ? 90000 : 12000);
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), limitMs);

  try {
    const headers = {
      "Content-Type": "application/json",
      ...authHeaders(),
    };
    // Точечное переопределение точки для конкретного запроса. X-Data-Account-ID —
    // самый приоритетный источник в бэкенде (accountID(c)), поэтому этого заголовка
    // достаточно, но дублируем в query/body (withParams/withBody) для полной надёжности.
    if (dataAccountId) headers["X-Data-Account-ID"] = String(dataAccountId);

    const requestToken = headers.Authorization;
    const res = await fetch(API + withParams(url, dataAccountId), {
      headers,
      ...fetchOptions,
      signal: controller.signal,
    });

    const text = await res.text();
    let data = {};

    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = text;
    }

    if (res.status === 401) {
      const isAuthRoute = url.startsWith("/auth/");

      if (!isAuthRoute && requestToken && requestToken === authHeaders().Authorization) {
        clearSession();
        // НЕ делаем window.location.reload(): фоновый опрос (каждые 5-30с) не должен
        // внезапно перезагружать страницу и стирать корзину/недозаполненные формы.
        // Сообщаем приложению на уровне React — оно мягко покажет экран входа.
        window.dispatchEvent(new Event("sales-session-expired"));
      }
      // Отклоняем и запись, и чтение. Иначе касса считает 401 успешной
      // продажей, очищает корзину и показывает ложное подтверждение.
      throw Object.assign(new Error(isAuthRoute ? data?.error || "Неверный логин или пароль" : "Сессия истекла. Войдите снова."), { status: 401 });
    }

    if (!res.ok) {
      if (data?.code === "cashier_required" && requestToken === authHeaders().Authorization &&
          String(headers["X-Data-Account-ID"]) === String(workspaceAccountId())) {
        setCurrentProfile(null);
        window.dispatchEvent(new Event("sales-cashiers-change"));
      }
      throw Object.assign(new Error(data?.error || `Ошибка сервера: ${res.status}`), { status: res.status, code: data?.code });
    }

    return data;
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(
        "Сервер долго не отвечает. Проверьте интернет и попробуйте ещё раз.",
        { cause: error }
      );
    }

    if (error instanceof TypeError) {
      throw new Error(
        "Нет связи с сервером. Проверьте интернет и попробуйте снова.",
        { cause: error }
      );
    }

    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

// Третий аргумент opts (необязательный) может нести { dataAccountId } —
// тогда запрос уйдёт в указанную точку, а не в текущую активную.
export async function get(url, opts = {}) {
  return request(url, opts);
}

export async function post(url, body, opts = {}) {
  return request(url, {
    ...opts,
    method: "POST",
    body: JSON.stringify(withBody(url, body, opts.dataAccountId)),
  });
}

export async function put(url, body, opts = {}) {
  return request(url, {
    ...opts,
    method: "PUT",
    body: JSON.stringify(withBody(url, body, opts.dataAccountId)),
  });
}

export async function del(url, body, opts = {}) {
  return request(url, {
    ...opts,
    method: "DELETE",
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(withBody(url, body, opts.dataAccountId)) }),
  });
}

// Загрузка защищённого файла (фото накладной) как object URL: <img src> не умеет
// слать заголовки авторизации, поэтому тянем как blob с авторизацией и оборачиваем
// в URL.createObjectURL. Не забудьте URL.revokeObjectURL после использования.
export async function fetchBlobUrl(url, opts = {}) {
  const headers = { ...authHeaders() };
  if (opts.dataAccountId) headers["X-Data-Account-ID"] = String(opts.dataAccountId);
  const res = await fetch(API + withParams(url, opts.dataAccountId), { headers });
  if (!res.ok) throw new Error("Не удалось загрузить файл");
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export const apiGet = get;
export const apiPost = post;
export const apiPut = put;
export const apiDelete = del;
