import assert from "node:assert/strict";
import test from "node:test";
import { cashierTime, cashierWindow, validCashierProfile } from "../src/utils/cashierClock.js";

const local = (day, hour, minute = 0) => new Date(2026, 0, day, hour, minute).getTime();
const profile = { id: 8, selectedBy: 22, pointId: 4100009, selectedAt: local(31, 10) };
const context = { point: 4100009, user: 22, resetTime: "07:00" };

test("касса сбрасывается ровно в 07:00, включая переход на новый месяц", () => {
  const start = local(32, 7);
  assert.equal(validCashierProfile(profile, { ...context, now: start - 1 }), true);
  assert.equal(validCashierProfile(profile, { ...context, now: start }), false);
  assert.equal(validCashierProfile({ ...profile, selectedAt: start }, { ...context, now: start }), true);
  assert.deepEqual(cashierWindow("07:00", start), { start, end: local(33, 7) });
});

test("у каждой точки своё время с точностью до минуты", () => {
  for (const [time, hour, minute] of [["07:43", 7, 43], ["00:00", 0, 0], ["23:59", 23, 59]]) {
    const now = local(32, hour, minute);
    assert.equal(cashierWindow(time, now - 1).end, now);
    assert.equal(cashierWindow(time, now).start, now);
    assert.equal(cashierWindow(time, now).end, local(33, hour, minute));
  }
  for (const time of [null, "", "7:1", "25:00", "12:60", "00:00:00"]) assert.equal(cashierTime(time), "07:00");
});

test("выбор кассира не переносится между логинами, точками и рабочими днями", () => {
  const current = { ...context, now: local(31, 12) };
  assert.equal(validCashierProfile(profile, current), true);
  for (const invalid of [null, { id: 8 }, { ...profile, selectedBy: 23 }, { ...profile, pointId: 4100010 },
    { ...profile, selectedAt: local(30, 8) }, { ...profile, selectedAt: local(31, 13) }]) {
    assert.equal(validCashierProfile(invalid, current), false);
  }
});
