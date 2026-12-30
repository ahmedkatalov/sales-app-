import assert from "node:assert/strict";
import test from "node:test";
import { businessDayAt, businessSettings, configureBusinessDay, receiptTime } from "../src/utils/businessDay.js";
import { businessISO } from "../src/utils/format.js";
import { cashierWindow, validCashierProfile } from "../src/utils/cashierClock.js";
import { normalizeSale, salesPresets, salesSeries } from "../src/utils/sales.js";
import { expenseDay } from "../src/utils/expenses.js";
import { teamPresets } from "../src/utils/team.js";
import { financePresets } from "../src/utils/finance.js";

const cafe = businessSettings({
  opensAt: "08:00", closesAt: "01:00", dayStartHour: 6, dayStartMinute: 30, utcOffsetMinutes: 180,
});
const at = value => new Date("2027-01-01T" + value + "+03:00");

test("после закрытия сегодняшние чеки остаются до сброса, включая смену года", () => {
  for (const [time, outside, nextDay] of [
    ["00:00", false, false], ["00:59", false, false], ["01:00", true, false],
    ["02:00", true, false], ["06:29:59.999", true, false], ["06:30", true, true], ["08:00", false, true],
  ]) {
    const snapshot = businessDayAt(at(time), cafe);
    assert.equal(snapshot.outsideHours, outside, time);
    assert.equal(snapshot.today, nextDay ? "2027-01-01" : "2026-12-31", time);
    assert.equal(snapshot.yesterday, nextDay ? "2026-12-31" : "2026-12-30", time);
    assert.equal(snapshot.resetAt, "06:30");
  }
});

test("график не меняет дату, корректно учитывается смена в один день и 24/7", () => {
  const normal = { ...cafe, opensAt: "09:15", closesAt: "18:45" };
  for (const time of ["09:14", "09:15", "18:44", "18:45", "20:00"]) {
    assert.equal(businessDayAt(at(time), normal).outsideHours, time < "09:15" || time >= "18:45");
    for (const same of ["00:00", "12:15", ""]) {
      const state = businessDayAt(at(time), { ...normal, opensAt: same, closesAt: same });
      assert.equal(state.outsideHours, false);
      assert.equal(state.today, businessISO(at(time), cafe));
    }
  }
  const legacy = businessSettings({ dayStartHour: 9 });
  assert.equal(businessDayAt(new Date(2028, 2, 1, 8, 59), legacy).today, "2028-02-29");
  assert.equal(businessDayAt(new Date(2028, 2, 1, 9), legacy).today, "2028-03-01");
});

test("дата продажи, расходы и отчёты используют часовой пояс точки", t => {
  configureBusinessDay(cafe);
  t.after(() => configureBusinessDay());
  const now = new Date("2026-12-31T23:00:00Z");
  const receipt = normalizeSale({ createdAt: now.toISOString() });
  assert.equal(receipt.calendarDay, "2027-01-01");
  assert.equal(receipt.timeLabel, "02:00");
  assert.match(receiptTime(receipt.createdAt), /01\.01\.(20)?27.*02:00/);
  assert.equal(receiptTime("bad date"), "");
  assert.equal(receipt.day, "2026-12-31");
  assert.equal(expenseDay(receipt), receipt.day);
  for (const presets of [salesPresets, teamPresets, financePresets]) {
    assert.equal(presets(businessISO(now)).find(p => p.id === "today").from, receipt.day);
    assert.equal(presets(businessISO(at("06:30"))).find(p => p.id === "today").from, "2027-01-01");
  }
  const receipts = ["2026-12-31T03:30:00Z", "2027-01-01T03:29:59Z"].map(createdAt => normalizeSale({ createdAt, total: 250 }));
  const { rows } = salesSeries(receipts, { from: receipt.day, to: receipt.day });
  assert.equal(rows[0].label, "06:30");
  assert.equal(rows[0].count, 1);
  assert.equal(rows.at(-1).label, "05:30");
  assert.equal(rows.at(-1).count, 1);
});

test("выбор кассира сбрасывается по времени точки независимо от даты чеков", () => {
  const context = { utcOffsetMinutes: 180, resetTime: "07:15", point: 1, user: 12 };
  const profile = { id: 8, selectedBy: 12, pointId: 1, selectedAt: at("00:10").getTime() };
  const boundary = at("07:15").getTime();
  assert.equal(cashierWindow("07:15", at("06:30").getTime(), 180).end, boundary);
  assert.equal(validCashierProfile(profile, { ...context, now: boundary - 1 }), true);
  assert.equal(validCashierProfile(profile, { ...context, now: boundary }), false);
  assert.equal(validCashierProfile({ ...profile, selectedAt: boundary }, { ...context, now: boundary }), true);
  assert.equal(cashierWindow("00:00", Date.parse("2026-12-31T23:00Z"), -300).end, Date.parse("2027-01-01T05:00Z"));
});
