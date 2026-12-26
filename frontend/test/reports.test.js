import test from "node:test";
import assert from "node:assert/strict";
import { aggregateAnalytics, analyticsRecordTotals } from "../src/utils/analytics.js";
import { expenseDay, expensePeriod, filterExpenses, parseExpenseAmount } from "../src/utils/expenses.js";
import { financeAmount, financeBridge, financeExportRows, financePrintHtml, validateFinanceReport } from "../src/utils/finance.js";
import { setDayStartHour } from "../src/utils/format.js";
import { filterSales, normalizeSale, salePaymentLabel, salesMetrics } from "../src/utils/sales.js";

test("Долги входят в выручку, при продаже получены только наличные и переводы", () => {
  const stats = salesMetrics({ totalRevenue: 123.51, cashTotal: 20.1, transferTotal: 80.2, debtTotal: 23.21, grossProfit: 42, totalDiscount: 12.5 });
  assert.equal(stats.paid, 100.3);
  assert.equal(stats.profit, 42);
  assert.equal(stats.debt, 23.21);
  assert.equal(stats.other, 0);
  const receipts = ["cash", "transfer", "debt", "other"].map((paymentType) => ({ paymentType, items: [] }));
  assert.equal(salePaymentLabel(receipts[2]), "В долг");
  assert.deepEqual(filterSales(receipts, "", "debt"), [receipts[2]]);
  assert.deepEqual(filterSales(receipts, "", "other"), [receipts[3]]);
});

test("Продажи и расходы после полуночи относятся к одному рабочему месяцу", (t) => {
  setDayStartHour(6);
  t.after(() => setDayStartHour(0));
  const now = new Date(2024, 2, 1, 5, 59);
  const night = { createdAt: now.toISOString() };
  const morning = { createdAt: new Date(2024, 2, 1, 6).toISOString() };
  assert.equal(expenseDay(night), "2024-02-29");
  assert.equal(expenseDay(night), normalizeSale(night).day);
  assert.equal(expenseDay({ createdAt: "2024-03-01" }), "2024-03-01");
  assert.deepEqual(expensePeriod("today", now), { from: "2024-02-29", to: "2024-02-29" });
  assert.deepEqual(expensePeriod("month", now), { from: "2024-02-01", to: "2024-02-29" });
  assert.deepEqual(filterExpenses([night, morning], expensePeriod("month", now)), [night]);
});

test("Месячный отчёт сохраняет дробную себестоимость и не показывает убыток из-за хвоста числа", () => {
  const first = { month: "2026-03", dataAccountId: 7, items: [{ name: "Чай", price: 0.3, cost: 0.1, qty: 1 }], expenses: [{ amount: 0.2 }] };
  const next = { month: "2026-04", dataAccountId: 7, items: [{ name: "Кофе", price: 1 / 3, cost: 0.004, qty: 3 }], expenses: [] };
  const report = aggregateAnalytics([first, next], { from: "2026-03", to: "2026-04" });
  assert.equal(analyticsRecordTotals(first).net, 0);
  assert.equal(report.lossMonths, 0);
  assert.equal(report.totals.revenue, 1.30);
  assert.equal(report.totals.cost, 0.11);
  assert.equal(report.totals.net, 0.99);
  assert.equal(report.workspaces[0].net, 0.99);
});

test("Проверка итогов, сверка с наличными, экспорт и печать используют одну формулу", () => {
  const report = {
    opening: { isSet: false, cash: 0, bank: 0, inventoryValue: 0, customerDebts: 0, supplierDebts: 0, owedToOwner: 0 },
    pnl: { revenueCash: 80, revenueCard: 120, revenueDebt: 60, revenue: 260, cogs: 30, grossProfit: 230, expenseCash: 20, expenseCard: 11, expenseOwner: 6, expenses: 37, netProfit: 193 },
    purchases: { cash: 50, card: 15, owner: 8, total: 73 },
    cash: { inSales: 80, inDebt: 20, inOwner: 12, inManual: 21, outManual: 8, outExpenses: 20, outPurchases: 50, outReimburse: 5, outWithdraw: 7, net: 43 },
    position: { cashNow: 143, bank: 304, inventory: 60, receivables: 35, payables: 20, owedToOwner: 51, netPosition: 471 },
  };
  assert.equal(validateFinanceReport(report), report);
  const movement = financeBridge(report).reduce((sum, row) => sum + row.amount, report.pnl.netProfit);
  assert.equal(movement, report.cash.net);
  const period = { from: "", to: "" };
  const rows = financeExportRows(report, period, "Точка", "сейчас");
  assert.ok(rows.some(([, field, value]) => field === "Всего закупок" && value === 73));
  assert.match(financePrintHtml(report, period, "Точка", "сейчас"), /Закупки на склад за период/);
  report.cash.net += 0.01;
  assert.throws(() => validateFinanceReport(report), /расходятся/);
});

test("Поле суммы принимает копейки и пробелы, отклоняет экспоненты и доли копеек", () => {
  assert.equal(financeAmount("-1 000,15"), -1000.15);
  assert.equal(parseExpenseAmount("1 000,15"), 1000.15);
  assert.ok(Number.isNaN(parseExpenseAmount("1e4")));
  assert.ok(Number.isNaN(financeAmount("0,001")));
});
