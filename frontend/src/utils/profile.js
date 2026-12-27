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
export function validateProfileSetting(path, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Настройки не удалось прочитать.');
  if (path === '/settings/business-day' && (!Number.isInteger(value.dayStartHour) || value.dayStartHour < 0 || value.dayStartHour > 23)) throw new Error('Не удалось прочитать начало рабочего дня.');
  if (path === '/settings/cashier' && cashierTime(value.resetTime) !== value.resetTime) throw new Error('Не удалось прочитать время выбора кассы.');
  if (path === '/online-orders/key' && (typeof value.key !== 'string' || !value.key)) throw new Error('Ключ не получен. Повторите загрузку.');
  if (path === '/settings/ai' && (typeof value.model !== 'string' || typeof value.baseUrl !== 'string' || typeof value.hasKey !== 'boolean')) throw new Error('Получены неполные настройки ИИ.');
  if (path === '/settings/ai/limits' && ![value.dailyRub, value.monthlyRub].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Не удалось прочитать лимиты ИИ.');
  if (path === '/settings/ai/usage' && (!Array.isArray(value.days) || !Array.isArray(value.models) ||
    !Number.isFinite(Date.parse(value.date)) || [value.today, value.total, ...value.days, ...value.models].some(row =>
      ![row?.calls, row?.totalTokens, row?.pricedCalls].every(n => Number.isSafeInteger(n) && n >= 0)))) throw new Error('Не удалось прочитать расходы на ИИ.');
  return value;
}
