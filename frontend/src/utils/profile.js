import { cashierTime } from './cashierClock.js';

export const DEFAULT_WORKER_PAGES = ['/pos', '/pending-payments', '/debts', '/expenses'];
export function profileRole(role) { return role === 'owner' ? 'Владелец' : role === 'branch_admin' || role === 'admin' ? 'Администратор' : 'Кассир'; }
export function profileInitials(name) { return String(name || '?').trim().split(/\s+/).slice(0, 2).map(s => s[0]).join('').toUpperCase(); }
export function profilePages(records, user) {
  const record = records.find(p => String(p.userId) === String(user.id || user.userId) && String(p.workspaceId) === String(user.workspaceId || 0));
  if (!record) return [...DEFAULT_WORKER_PAGES];
  let pages = record.pages;
  if (typeof pages === 'string') { try { pages = JSON.parse(pages); } catch { return null; } }
  return Array.isArray(pages) && pages.every(p => typeof p === 'string') ? [...new Set(pages)] : null;
}
export function profileMatches(search, ...values) { return values.join(' ').toLocaleLowerCase('ru').includes(search.trim().toLocaleLowerCase('ru')); }
// A manager can see namesakes from different logins in the same list.
// Only the selector needs a number. The receipt keeps the original name.
export function cashierChoices(items) {
  const counts = new Map();
  for (const { name } of items) counts.set(name, (counts.get(name) || 0) + 1);
  return items.map(person => counts.get(person.name) > 1
    ? { ...person, displayName: `${person.name} · №${person.id}` }
    : person);
}
export function cashierAccounts(users, access, dataAccountId) {
  const isWorker = entry => ['worker', 'workspace'].includes(entry.role);
  const atPoint = entry => Number(entry.dataAccountId) === Number(dataAccountId);
  const additional = new Set((access || []).filter(entry => isWorker(entry) && atPoint(entry)).map(entry => Number(entry.userId)));
  return (users || [])
    .filter(user => isWorker(user) && (atPoint(user) || additional.has(Number(user.id))))
    .map(user => ({ id: Number(user.id), username: user.username }))
    .filter(user => Number.isSafeInteger(user.id) && user.id > 0)
    .sort((a, b) => a.username.localeCompare(b.username, 'ru'));
}
export function validateProfileList(value) {
  if (!Array.isArray(value) || value.some(row => !row || !row.id)) throw new Error('Сервер вернул неполный список. Обновите данные.');
  return value;
}

const isClockTime = time => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
const hhmm = (hour, minute) => [hour, minute].map(n => String(n).padStart(2, '0')).join(':');

export function pointTimeLabel(offset) {
  if (!Number.isInteger(offset)) return 'Время точки';
  return `Время точки · UTC${offset < 0 ? '-' : '+'}${hhmm(Math.floor(Math.abs(offset) / 60), Math.abs(offset) % 60)}`;
}

export function businessDayForm(settings) {
  const { dayStartHour, dayStartMinute, opensAt, closesAt } = settings;
  const mode = !opensAt ? 'none' : opensAt === closesAt ? 'always' : 'daily';
  return { mode, opensAt, closesAt, start: hhmm(dayStartHour, dayStartMinute) };
}

export function businessDayPayload({ start, opensAt, closesAt, mode }) {
  if (!isClockTime(start)) return null;
  const [dayStartHour, dayStartMinute] = start.split(':').map(Number);
  if (mode === 'none') return { dayStartHour, dayStartMinute, opensAt: '', closesAt: '' };
  if (mode === 'always') {
    const time = opensAt === closesAt && isClockTime(opensAt) ? opensAt : '00:00';
    return { dayStartHour, dayStartMinute, opensAt: time, closesAt: time };
  }
  if (!isClockTime(opensAt) || !isClockTime(closesAt)) return null;
  return { dayStartHour, dayStartMinute, opensAt, closesAt };
}

export function businessDayExample({ start, opensAt, closesAt, mode }) {
  if (!isClockTime(start)) return null;
  const [hour, minute] = start.split(':').map(Number);
  const before = hhmm(minute ? hour : (hour + 23) % 24, (minute + 59) % 60);
  const daily = mode === 'daily' && isClockTime(opensAt) && isClockTime(closesAt) && opensAt !== closesAt;
  const overnight = daily && closesAt < opensAt;
  const duringWork = daily && (overnight ? start >= opensAt || start < closesAt : start >= opensAt && start < closesAt);
  const warning = daily && start === closesAt
    ? 'Сброс совпадает с закрытием. Поздние чеки попадут в новый день. Оставьте запас после закрытия.'
    : duringWork ? 'Сброс приходится на часы работы. Продажи до и после сброса попадут в разные дни.' : '';
  // Show a real example one hour after an overnight closing, including partial hours.
  const lateTime = overnight && closesAt < '23:00' ? hhmm(Number(closesAt.slice(0, 2)) + 1, closesAt.slice(3)) : '';
  return { before, overnight, warning, lateTime, lateDay: lateTime && lateTime < start ? '10 мая' : '11 мая' };
}

export function confirmBusinessDay(result, requested) {
  if (result?.ok !== true || !Number.isInteger(result.utcOffsetMinutes) ||
      Object.keys(requested).some(key => result[key] !== requested[key])) {
    throw new Error('Сервер не подтвердил график и время сброса. Обновите страницу и проверьте настройки.');
  }
  return validateProfileSetting('/settings/business-day', result);
}

export function validateProfileSetting(path, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Настройки не удалось прочитать.');
  if (path === '/settings/business-day') {
    const { dayStartHour, dayStartMinute = 0, opensAt = '', closesAt = '', utcOffsetMinutes } = value;
    if (!Number.isInteger(dayStartHour) || dayStartHour < 0 || dayStartHour > 23 ||
        !Number.isInteger(dayStartMinute) || dayStartMinute < 0 || dayStartMinute > 59) throw new Error('Не удалось прочитать начало кассового дня.');
    if ((opensAt !== '' || closesAt !== '') && (!isClockTime(opensAt) || !isClockTime(closesAt))) throw new Error('Не удалось прочитать график работы.');
    if (utcOffsetMinutes !== undefined && (!Number.isInteger(utcOffsetMinutes) || Math.abs(utcOffsetMinutes) > 840)) throw new Error('Не удалось прочитать часовой пояс точки.');
    return { ...value, dayStartMinute, opensAt, closesAt };
  }
  if (path === '/settings/cashier' && cashierTime(value.resetTime) !== value.resetTime) throw new Error('Не удалось прочитать время выбора кассы.');
  if (path === '/online-orders/key' && (typeof value.key !== 'string' || !value.key)) throw new Error('Ключ не получен. Повторите загрузку.');
  if (path === '/settings/ai' && (typeof value.model !== 'string' || typeof value.baseUrl !== 'string' || typeof value.hasKey !== 'boolean')) throw new Error('Получены неполные настройки ИИ.');
  if (path === '/settings/ai/limits' && ![value.dailyRub, value.monthlyRub].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Не удалось прочитать лимиты ИИ.');
  if (path === '/settings/ai/usage' && (!Array.isArray(value.days) || !Array.isArray(value.models) ||
    !Number.isFinite(Date.parse(value.date)) || [value.today, value.total, ...value.days, ...value.models].some(row =>
      ![row?.calls, row?.totalTokens, row?.pricedCalls].every(n => Number.isSafeInteger(n) && n >= 0)))) throw new Error('Не удалось прочитать расходы на ИИ.');
  return value;
}
