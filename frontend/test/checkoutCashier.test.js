import test from "node:test";
import assert from "node:assert/strict";
import { checkoutCashier } from "../src/utils/checkout.js";
import { renderReceiptCanvases } from "../src/utils/receiptRaster.js";

test("кассир перед оплатой должен совпадать с выбранным в открытой кассе", () => {
  const ahmed = { id: 8, name: "Ахмед", accountId: 5 };
  const magomed = { id: 9, name: "Магомед", accountId: 5 };
  const employee = { employeeId: 8, employeeName: "Ахмед" };
  assert.deepEqual(checkoutCashier(ahmed, { ...ahmed, id: "8" }, true), employee);
  assert.equal(checkoutCashier(ahmed, null, true), null);
  assert.equal(checkoutCashier(ahmed, magomed, true), null);
  assert.equal(checkoutCashier(ahmed, { ...ahmed, accountId: 6 }, true), null);
  assert.equal(checkoutCashier(ahmed, { ...ahmed, name: "Другое имя" }, true), null);
  assert.deepEqual(checkoutCashier(magomed, magomed, true), { employeeId: 9, employeeName: "Магомед" });
  assert.equal(checkoutCashier(null, null, true, "Общий логин"), null);
  assert.equal(checkoutCashier(ahmed, null, false), null);
  assert.deepEqual(checkoutCashier(ahmed, ahmed, false), employee);
  assert.deepEqual(checkoutCashier(null, null, false, "Амина"), { employeeId: 0, employeeName: "Амина" });
});

test("на ленте 58 и 80 мм печатается кассир из чека, старый чек без имени остаётся без подписи", t => {
  const original = globalThis.document;
  t.after(() => {
    if (original) globalThis.document = original;
    else delete globalThis.document;
  });
  const lines = [];
  const context = {
    measureText: text => ({ width: String(text).length * 10 }),
    fillRect() {},
    fillText: text => lines.push(text),
  };
  globalThis.document = { createElement: () => ({ getContext: () => context }) };
  const receipt = { saleId: 42, items: [], total: 0, paymentType: "cash" };
  for (const width of [384, 576]) {
    for (const employeeName of ["Ахмед", "Магомед", undefined]) {
      lines.length = 0;
      const [canvas] = renderReceiptCanvases({ ...receipt, employeeName }, { width });
      assert.ok(canvas.height > 0);
      assert.deepEqual(lines.filter(line => line.includes("Кассир")), employeeName ? ["Кассир · " + employeeName] : []);
    }
  }
});
