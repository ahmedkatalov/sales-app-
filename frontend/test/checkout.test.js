import test from "node:test";
import assert from "node:assert/strict";
import { cashPayment, checkoutTotals, lineTotal, onlineCartItems, parseCash, saveCheckout } from "../src/utils/checkout.js";
import { catalogSales } from "../src/utils/catalogSales.js";
import { setDayStartHour } from "../src/utils/format.js";

test("скидка и сдача совпадают с контрольным чеком TestRegisterDayReconcilesSalesCashAndFinance", () => {
  const lines = [{ price: 100.05, qty: 1 }, { price: 80, qty: 1 }];
  const sale = checkoutTotals(lines, "10");
  assert.equal(sale.subtotal, 180.05);
  assert.equal(sale.discountAmount, 18.01);
  assert.equal(sale.total, 162.04);
  assert.equal(cashPayment(sale.total, "200").change, 37.96);
  assert.equal(cashPayment(sale.total, "162,03").insufficient, true);
  assert.equal(cashPayment(sale.total, "").received, 162.04);
  assert.equal(cashPayment(sale.total, "0").insufficient, true);
  assert.equal(cashPayment(0.30, "0,30").change, 0);
});

test("дробные количества и скидки не теряют копейку при дополнении", () => {
  assert.equal(lineTotal({ price: 2.01, qty: 0.5 }), 1.01);
  assert.equal(lineTotal({ price: 1e-7, qty: 1e7 }), 1);
  const items = [{ price: 0.05, qty: 1 }, { price: 0.05, qty: 1 }];
  assert.equal(checkoutTotals(items, 10).total, 0.09);
  assert.equal(checkoutTotals(items, "5,0").discountAmount, 0.01);
  assert.equal(checkoutTotals(items, 100).total, 0);
  assert.equal(checkoutTotals(items, "").total, 0.1);
  for (const bad of ["-10", "101", "abc", "1e2"]) assert.equal(checkoutTotals(items, bad).valid, false);
  assert.equal(checkoutTotals([{ price: 1e24, qty: 10 }]).valid, false);
  for (const qty of [0, -1, null, NaN, Infinity]) assert.equal(checkoutTotals([{ price: 100, qty }]).valid, false);
});

test("две строки интернет-заказа с одним товаром сохраняют разные цены", () => {
  const items = onlineCartItems({ id: 8, items: [
    { productId: 7, price: 0, qty: 1 },
    { name: " чай ", price: 75.05, qty: 2 },
    { name: "Печенье", price: 20, qty: 1 },
  ] }, [{ id: 7, name: "Чай", price: 110, cost: 10 }]);
  assert.equal(items[0].price, 0);
  assert.equal(items[1].productId, 7);
  assert.notEqual(items[0].lineKey, items[1].lineKey);
  assert.equal(items[2].custom, true);
  assert.equal(checkoutTotals(items).total, 170.10);
});

test("отчёт товаров округляет суммарную себестоимость и не выдумывает количество для старого чека", () => {
  const createdAt = "2026-03-05T12:00:00";
  const report = catalogSales([
    { createdAt, total: 3, items: [{ productId: 1, qty: 2, total: 3, cost: 0.0025 }] },
    { createdAt, total: 2, items: null },
  ], "2026-03");
  assert.deepEqual(report.monthTotals, { quantity: 2, cost: 0.01, revenue: 5, cleanProfit: 4.99 });
  assert.equal(report.dailyProfit[0].profit, 4.99);
});

test("пустая фактическая сумма при закрытии смены отличается от пересчитанного нуля", () => {
  for (const bad of ["", " ", "текст", "-1", "2,555", "2e10", "1.1.1", "Infinity"]) assert.ok(Number.isNaN(parseCash(bad)));
  assert.equal(parseCash("0"), 0);
  assert.equal(parseCash("1 120,05"), 1120.05);
});

test("после обрыва связи повторяем исходный ключ, после успеха выдаём новый", async () => {
  const attempt = { current: null };
  const keys = [];
  const post = async (_, { clientRef }) => {
    keys.push(clientRef);
    if (keys.length === 1) throw new Error("offline");
    if (keys.length === 2) return undefined;
    return { id: 21, total: 15 };
  };
  const save = () => saveCheckout(post, attempt, "/pending-sales", { items: [{ price: 15, qty: 1 }] });
  await assert.rejects(save, /не подтверждено/);
  await assert.rejects(save, /не подтверждено/);
  await save();
  await save();
  assert.equal(keys[0], keys[1]);
  assert.equal(keys[0], keys[2]);
  assert.notEqual(keys[0], keys[3]);
  assert.equal(attempt.current, null);
});

test("карточки товаров и диаграмма учитывают выручку после скидки и рабочую дату", () => {
  setDayStartHour(6);
  try {
    const report = catalogSales([
      { createdAt: "2026-03-01T04:30:00", subtotal: 180.05, total: 162.04, items: [
        { productId: 1, qty: 1, total: 100.05, netTotal: 90.04, cost: 15.25 },
        { productId: 2, qty: 1, total: 80, netTotal: 72, cost: 35.05 },
      ] },
      { createdAt: "2026-03-01T04:31:00", subtotal: 80, total: 0, items: [
        { type: "Доп. позиция", name: "Чай", qty: 1, total: 80, netTotal: 0, cost: 0 },
      ] },
      { createdAt: "2026-03-01T06:00:00", total: 120, items: [] },
    ], "2026-02");
    assert.equal(report.byId.get(1).revenue, 90.04);
    assert.equal(report.byId.get(2).revenue, 72);
    assert.equal(report.byName.size, 0);
    assert.equal(report.monthTotals.revenue, 162.04);
    assert.equal(report.monthTotals.quantity, 3);
    assert.equal(report.dailyProfit[0].day, "2026-02-28");
    assert.equal(report.dailyProfit[0].profit.toFixed(2), "111.74");
  } finally {
    setDayStartHour(0);
  }
});
