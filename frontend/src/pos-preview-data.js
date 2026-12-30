import { checkoutTotals, lineTotal, parseCash, roundMoney } from "./utils/checkout";
import { businessISO } from './utils/businessDay';
import { receiptAppearance } from './utils/receiptAppearance';
import { getProfilePreviewReceiptSettings } from './profile-preview-data';

// Cash-register transactions in the preview exist only in this module's memory.
const receipts = [];
const clientRefs = new Map();
const pendingAdditions = new Set();
const previewNow = Date.now();
const pendingSeed = [
  { id: 401, employeeName: 'Анна', minutes: 72, subtotal: 790, discountPercent: 10, discountAmount: 79, total: 711, items: [{ name: 'Капучино', price: 250, qty: 2, total: 500 }, { name: 'Круассан с миндалём', price: 290, qty: 1, total: 290 }] },
  { id: 402, employeeName: 'Михаил', minutes: 38, total: 620, items: [{ name: 'Латте с солёной карамелью', price: 320, qty: 1, total: 320 }, { name: 'Гранатовый тоник', price: 300, qty: 1, total: 300 }] },
  { id: 403, employeeName: 'Анна', minutes: 18, total: 360, items: [{ name: 'Эспрессо', price: 180, qty: 2, total: 360 }] },
  { id: 404, employeeName: 'Мария', minutes: 6, total: 510, items: [{ name: 'Флэт уайт', price: 260, qty: 1, total: 260 }, { name: 'Капучино', price: 250, qty: 1, total: 250 }] },
  { id: 405, employeeName: 'Михаил', minutes: 2, subtotal: 70, discountPercent: 100, discountAmount: 70, total: 0, items: [{ name: 'Дополнительный шот эспрессо', price: 70, qty: 1, total: 70 }] },
  { id: 406, employeeName: 'Мария', minutes: 1560, total: 450, items: [{ name: 'Круассан с лососем и сливочным сыром', price: 450, qty: 1, total: 450 }] },
].map(({ minutes, ...sale }) => ({ ...sale, revision: 0, createdAt: new Date(previewNow - minutes * 60000).toISOString() }));
const pending = structuredClone(pendingSeed);
let pendingScenario = 'normal';

export function setPendingPreviewScenario(scenario) {
  pendingScenario = scenario;
  pending.splice(0, pending.length, ...structuredClone(pendingSeed));
  pendingAdditions.clear();
}
let receiptId = 1000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

let shift = null;
let shiftId = 0;
let movements = [];
function startShift(openingCash, openedBy, cashSales = 0, cashOut = 0) {
  movements = cashOut ? [{ id: 1, type: 'out', amount: cashOut, by: openedBy, createdAt: new Date().toISOString(), note: 'В сейф' }] : [];
  shift = {
    id: ++shiftId, status: 'open', businessDate: businessISO(), openedAt: new Date().toISOString(), openedBy,
    openingCash, cashSales, cashIn: 0, cashOut, cashExpenses: 0, ownerCash: 0, debtCash: 0,
    expectedCash: roundMoney(openingCash + cashSales - cashOut),
  };
}

export function initPreviewShift(cashSales, cashOut) {
  if (new URLSearchParams(location.search).get('shift') !== 'closed') startShift(3000, 'Анна', cashSales, cashOut);
}

function currentShift() {
  if (shift && shift.businessDate !== businessISO()) shift = null;
  return shift;
}

function shiftConflict() {
  return json({ code: 'shift_required', error: 'Смена изменилась. Обновите кассу.', businessDate: businessISO() }, 409);
}

function changeCash(field, amount) {
  shift[field] = roundMoney(shift[field] + amount);
  shift.expectedCash = roundMoney(shift.openingCash + shift.cashSales + shift.cashIn - shift.cashOut - shift.cashExpenses);
}

export function applyPreviewExpense(expense) {
  if (!currentShift() || shift.id !== expense.shiftId) return shiftConflict();
  if (expense.paymentSource === 'cash') changeCash('cashExpenses', expense.amount);
  return null;
}

function recordReceipt(receipt) {
  receipts.unshift(receipt);
  receipt.shiftId = shift.id;
  if (receipt.paymentType === 'cash') changeCash('cashSales', receipt.total);
}

function cashResponse(path, method, body) {
  const businessDate = businessISO();
  const state = () => json({ businessDate, open: Boolean(shift), shift, id: shift?.id });
  if (method === 'GET' && path === '/cash/shift/current') return state();
  if (method === 'GET' && path === '/cash/shift/movements') return json(movements);
  if (method === 'GET' && path === '/cash/shift/sales') {
    const sales = receipts.filter(sale => shift ? sale.shiftId === shift.id : businessISO(new Date(sale.createdAt)) === businessDate);
    return json({ open: Boolean(shift), scope: shift ? 'shift' : 'today', businessDate, openedAt: shift?.openedAt, openedBy: shift?.openedBy, sales });
  }
  if (method !== 'POST') return null;
  const valid = value => parseCash(value) === value;
  if (path === '/cash/shift/open') {
    if (shift || (body.businessDate && body.businessDate !== businessDate)) return shiftConflict();
    if (!valid(body.openingCash)) return json({ error: 'Укажите начальную сумму от нуля.' }, 400);
    startShift(body.openingCash, body.openedBy);
    return state();
  }
  if (!shift || (body.shiftId && body.shiftId !== shift.id)) return shiftConflict();
  if (path === '/cash/movement' && body.clientRef) {
    const prior = movements.find(m => m.clientRef === body.clientRef);
    if (prior) return ['amount', 'type', 'by', 'note'].every(field => body[field] === prior[field])
      ? state() : json({ code: 'movement_changed', error: 'Движение уже записано.' }, 409);
  }
  if (body.expectedCash != null && body.expectedCash !== shift.expectedCash) {
    return json({ error: 'Сумма в кассе изменилась. Обновите кассу.' }, 409);
  }
  if (path === '/cash/movement') {
    if (!['in', 'out'].includes(body.type) || !valid(body.amount) || body.amount <= 0) return json({ error: 'Проверьте движение наличных.' }, 400);
    movements.unshift({ ...body, id: movements.length + 1, createdAt: new Date().toISOString() });
    changeCash(body.type === 'in' ? 'cashIn' : 'cashOut', body.amount);
    return state();
  }
  if (path === '/cash/shift/close') {
    if (!valid(body.countedCash)) return json({ error: 'Укажите пересчитанную сумму.' }, 400);
    const result = { ...shift, open: false, status: 'closed', countedCash: body.countedCash, difference: roundMoney(body.countedCash - shift.expectedCash) };
    shift = null;
    return json(result);
  }
  return null;
}

function purchaseReceipt(sale, settings, delivery = 'print') {
  if (!settings.enabled || !['cash', 'transfer'].includes(sale.paymentType)) return undefined;
  return {
    saleId: sale.id, ...receiptAppearance(settings), createdAt: sale.createdAt,
    employeeName: sale.employeeName,
    paymentType: sale.paymentType, subtotal: sale.subtotal ?? sale.total, discountAmount: sale.discountAmount ?? 0,
    total: sale.total, cashGiven: sale.cashGiven ?? 0,
    items: sale.items.map(({ name, qty, price, total }) => ({ name, qty, price, total })),
    delivery,
  };
}

export function posPreviewResponse(url, options = {}) {
  const path = new URL(url, window.location.origin).pathname.replace(/^\/api/, '');
  const method = options.method || 'GET';
  currentShift();
  if (path.startsWith('/cash/')) return cashResponse(path, method, JSON.parse(options.body || '{}'));
  const settings = getProfilePreviewReceiptSettings();
  const paidMatch = path.match(/^\/sales\/(\d+)\/receipt(\/send)?$/);
  if (paidMatch) {
    const sale = receipts.find((item) => item.id === Number(paidMatch[1]));
    const current = sale && purchaseReceipt(sale, settings, sale.receipt?.delivery);
    if (!current) return json({ error: 'Подтверждение покупки недоступно.' }, 404);
    if (method === 'POST' && paidMatch[2] && settings.mode === 'webhook' && sale.receipt) {
      sale.receipt = { ...current, delivery: 'sent' };
      return json(sale.receipt);
    }
    if (method === 'GET' && !paidMatch[2]) return json(current);
    return json({ error: 'Отправка этой покупки недоступна.' }, 400);
  }
  if (method === 'GET') {
    if (path === '/receipts/status') return json({ enabled: settings.enabled, ...receiptAppearance(settings) });
    if (path === '/cards' && pendingScenario === 'cards-error') return json({ error: 'Демонстрационный сбой загрузки счетов' }, 503);
    if (path === '/cards') return json([{ id: 1, name: 'Основной счёт', owner: 'Демонстрационная точка' }]);
    if (path === '/debt-customers') return json([{ id: 1, name: 'Александр', debtTotal: 1200 }, { id: 2, name: 'Мария', debtTotal: 450 }]);
    if (path === '/online-orders') return json([]);
    if (path === '/pending-sales' && pendingScenario === 'load-error') return json({ error: 'Демонстрационный сбой связи с сервером' }, 503);
    if (path === '/pending-sales') return json(pendingScenario === 'empty' ? [] : pending);
    if (path === '/sales' && receipts.length) return json(receipts);
  }
  const pendingMatch = path.match(/^\/pending-sales\/(\d+)(?:\/(confirm|items))?$/);
  if (pendingMatch && (method === 'POST' || method === 'DELETE')) {
    const index = pending.findIndex(sale => sale.id === Number(pendingMatch[1]));
    if (index < 0) return json({ error: 'Этот чек уже обработан' }, 409);
    const sale = pending[index];
    const action = pendingMatch[2];
    if (method === 'POST' && action === 'items') {
      const { clientRef, items } = JSON.parse(options.body || '{}');
      const reference = `${sale.id}:${clientRef}`;
      if (pendingAdditions.has(reference)) return json(sale);
      const allItems = [...sale.items, ...items.map(item => ({ ...item, total: lineTotal(item) }))];
      const { subtotal, discountAmount, total } = checkoutTotals(allItems, sale.discountPercent);
      const updated = { ...sale, items: allItems, subtotal, discountAmount, total, revision: sale.revision + 1 };
      pending[index] = updated;
      pendingAdditions.add(reference);
      return json(updated);
    }
    if (method === 'POST' && action === 'confirm') {
      if (pendingScenario === 'payment-error') return json({ error: 'Демонстрационный сбой оплаты. Чек остаётся в ожидании.' }, 503);
      const payment = JSON.parse(options.body || '{}');
      if (!shift || (payment.shiftId && shift.id !== payment.shiftId)) return shiftConflict();
      if ((payment.revision ?? 0) !== sale.revision) return json({ error: 'Заказ изменился. Проверьте новый состав и сумму.' }, 409);
      const receipt = { ...sale, ...payment, id: ++receiptId, createdAt: new Date().toISOString(), changeAmount: payment.paymentType === 'cash' ? payment.cashGiven - sale.total : 0 };
      receipt.receipt = purchaseReceipt(receipt, settings, settings.mode === 'webhook' ? 'sent' : 'print');
      recordReceipt(receipt);
      pending.splice(index, 1);
      return json(receipt);
    }
    pending.splice(index, 1);
    return json({ ok: true });
  }
  if (method === 'POST' && (path === '/sales' || path === '/pending-sales')) {
    const body = JSON.parse(options.body || '{}');
    if (path === '/sales' && body.clientRef && clientRefs.has(body.clientRef)) return json(clientRefs.get(body.clientRef));
    if (path === '/sales' && (!shift || (body.shiftId && shift.id !== body.shiftId))) return shiftConflict();
    const { subtotal, discountAmount, total } = checkoutTotals(body.items || [], body.discountPercent);
    const items = (body.items || []).map(item => ({ ...item, total: lineTotal(item) }));
    const receipt = { ...body, items, id: ++receiptId, subtotal, discountAmount, total, revision: 0, changeAmount: body.paymentType === 'cash' ? body.cashGiven - total : 0, createdAt: new Date().toISOString() };
    if (path === '/pending-sales') pending.unshift(receipt);
    else {
      receipt.receipt = purchaseReceipt(receipt, settings, settings.mode === 'webhook' ? 'sent' : 'print');
      recordReceipt(receipt);
      if (body.clientRef) clientRefs.set(body.clientRef, receipt);
    }
    return json(receipt);
  }
  return null;
}
