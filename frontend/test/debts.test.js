import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDebtCustomers, parseDebtAmount } from "../src/utils/debts.js";

const now = Date.parse("2026-11-30T12:00:00Z");
const debt = (amount, daysAgo = 0, status = "open") => ({
  customerId: 1, amount, status, createdAt: new Date(now - daysAgo * 86400000).toISOString(),
});
const payment = (amount) => ({ customerId: 1, amount });

test("debt settlement does not leave a fractional kopeck or count old paid records twice", () => {
  const [customer] = buildDebtCustomers({
    debts: [debt(0.1), debt(0.2), debt(100, 50, "paid")],
    payments: [payment(0.3)],
  }, now);
  assert.equal(customer.borrowed, 100.3);
  assert.equal(customer.paid, 100.3);
  assert.equal(customer.remaining, 0);
  assert.equal(customer.ageDays, null);
  assert.equal(customer.isPaid, true);
});

test("repaid purchases no longer make today's debt look overdue", () => {
  const debts = [debt(0.3, 1), debt(0.1, 60), debt(0.2, 45)];
  const [remaining] = buildDebtCustomers({ debts, payments: [payment(0.3)] }, now);
  assert.equal(remaining.ageDays, 1);
  assert.equal(remaining.remaining, 0.3);
  const [partial] = buildDebtCustomers({ debts, payments: [payment(0.29)] }, now);
  assert.equal(partial.ageDays, 45);
  assert.equal(partial.remaining, 0.31);
});

test("repayment accepts rubles and kopecks, rejects sub-kopeck amounts and exponents", () => {
  assert.equal(parseDebtAmount("1 080,99"), 1080.99);
  assert.equal(parseDebtAmount(".01"), 0.01);
  for (const value of ["", "0", "0,001", "4.999", "1e2", "0x10", "-2"]) {
    assert.ok(Number.isNaN(parseDebtAmount(value)), value);
  }
});
