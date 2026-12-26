import { parseCash } from "./checkout.js";
import { num } from "./format.js";

export function debtTimestamp(value) {
  const timestamp = Date.parse(value || "");
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function parseDebtAmount(value) {
  const amount = parseCash(String(value).trim().replace(/^[.,]/, "0."));
  return amount > 0 ? amount : NaN;
}

const cents = (record) => Math.round(num(record.amount) * 100);
const sumCents = (records) => records.reduce((sum, record) => sum + cents(record), 0);

// В журнале платёж относится к клиенту. Для оценки давности считаем, что
// сначала покрываются старые покупки, даже если статус в базе остался open.
function oldestOutstanding(open, paidCents) {
  const ordered = [...open].sort((a, b) =>
    (debtTimestamp(a.createdAt) ?? -Infinity) - (debtTimestamp(b.createdAt) ?? -Infinity) || num(a.id) - num(b.id));
  for (const record of ordered) {
    paidCents -= cents(record);
    if (paidCents < 0) return debtTimestamp(record.createdAt);
  }
  return null;
}

// The backend balance is the sum of open purchases minus the payment journal.
// Old 'paid' records remain settled and are included only in historical totals.
export function buildDebtCustomers({ customers = [], debts = [], payments = [] }, now) {
  const groups = new Map();
  const ensure = (id, name = "") => {
    const key = String(id || 0);
    if (!groups.has(key)) groups.set(key, { id: Number(id) || 0, name: name || (id ? `Клиент №${id}` : "Клиент не указан"), records: [], payments: [] });
    return groups.get(key);
  };
  customers.forEach((customer) => {
    const group = ensure(customer.id, customer.name);
    group.createdAt = customer.createdAt;
  });
  debts.forEach((debt) => ensure(debt.customerId, debt.customerName).records.push(debt));
  payments.forEach((payment) => ensure(payment.customerId).payments.push(payment));

  return [...groups.values()].filter((group) => group.records.length || group.payments.length).map((group) => {
    const open = group.records.filter((record) => record.status === "open");
    const openAmount = sumCents(open);
    const legacyPaid = sumCents(group.records.filter((record) => record.status === "paid"));
    const journalPaid = sumCents(group.payments);
    const borrowed = (openAmount + legacyPaid) / 100;
    const paid = (journalPaid + legacyPaid) / 100;
    const remaining = Math.max(0, openAmount - journalPaid) / 100;
    const firstOpenAt = remaining ? oldestOutstanding(open, journalPaid) : null;
    const activityDates = [...group.records, ...group.payments].map((entry) => debtTimestamp(entry.createdAt)).filter((date) => date !== null);
    const lastActivity = activityDates.length ? Math.max(...activityDates) : debtTimestamp(group.createdAt);
    return {
      ...group, borrowed, paid, remaining, firstOpenAt, lastActivity,
      ageDays: firstOpenAt === null ? null : Math.floor(Math.max(0, now - firstOpenAt) / 86400000),
      isPaid: remaining === 0,
      percentPaid: borrowed > 0 ? Math.min(100, Math.max(0, (paid / borrowed) * 100)) : 0,
    };
  });
}
