import assert from "node:assert/strict";
import test from "node:test";
import { selectPosition } from "../src/utils/selectPosition.js";

const viewport = { left: 0, top: 0, width: 1440, height: 820 };
const cashier = { left: 1264, top: 20, width: 156, height: 44 };
const menu = { width: 272, height: 256 };

test("the cashier menu opens below the name, aligned to the right edge of the field", () => {
  const { left, top } = selectPosition(cashier, viewport, menu);
  assert.equal(left + menu.width, cashier.left + cashier.width);
  assert.equal(top, cashier.top + cashier.height + 8);
});

test("the menu opens upward when the field is near the bottom of a modal", () => {
  const field = { ...cashier, left: 40, top: 710 };
  const result = selectPosition(field, viewport, menu);
  assert.equal(result.left, field.left);
  assert.equal(result.top + menu.height, field.top - 8);
  assert.ok(result.maxHeight >= menu.height);
});

test("a long list uses the larger space and stays within the visible dialog", () => {
  const area = { left: 25, top: 60, width: 800, height: 520 };
  for (const x of [0, 340, 644]) {
    for (const y of [0, 200, 260, 470]) {
      const field = { ...cashier, left: area.left + x, top: area.top + y };
      const result = selectPosition(field, area, { ...menu, height: 500 });
      assert.ok(result.left >= 12 && result.left + menu.width <= area.width - 12);
      assert.ok(result.top >= 12 && result.top + result.maxHeight <= area.height - 12);
      assert.ok(result.top >= y + field.height + 8 || result.top + result.maxHeight <= y - 8);
      assert.equal(result.maxHeight, Math.max(y, area.height - y - field.height) - 20);
    }
  }
});
