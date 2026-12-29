import test from "node:test";
import assert from "node:assert/strict";
import { receiptAppearance, prepareTitleFont, titleFont } from "../src/utils/receiptAppearance.js";
import { pointTestReceipt, TEST_RECEIPT } from "../src/utils/testReceipt.js";
import { renderReceiptCanvases, renderTestReceiptCanvases } from "../src/utils/receiptRaster.js";

function trackPrinting(t) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const lines = [];
  const ctx = {
    measureText(text) { return { width: Array.from(text).length * 15 }; },
    fillRect() {},
    fillText(text, x, y) { lines.push({ text, x, y, font: this.font, align: this.textAlign }); },
  };
  Object.defineProperty(globalThis, "document", { value: { createElement: () => ({ getContext: () => ctx }) }, configurable: true });
  t.after(() => descriptor ? Object.defineProperty(globalThis, "document", descriptor) : Reflect.deleteProperty(globalThis, "document"));
  return lines;
}

test("старые настройки используют имя точки, шрифт и размер выбираются из списка", () => {
  const defaults = { shopName: "Центр", shopFont: "sans", shopSize: "medium", showBrand: true };
  assert.deepEqual(receiptAppearance(undefined, "Центр"), defaults);
  assert.deepEqual(receiptAppearance({ shopName: "   ", shopFont: "constructor", shopSize: "97px", endpoint: "private" }, "Центр"), defaults);
  assert.equal(titleFont({ shopFont: "custom" }).css, titleFont(defaults).css);
  assert.equal(pointTestReceipt({ shopName: " Центр " }, "Центр").testPointName, "");
});

test("обычный и пробный чеки начинают с названия, маленькая подпись идёт последней и отключается", t => {
  const lines = trackPrinting(t);
  const variants = new Set();
  for (const shopFont of ["sans", "serif", "italic", "mono"]) {
    const settings = { shopName: "Кофе · Avelór", shopFont, shopSize: "large" };
    const sample = pointTestReceipt(settings, "Север");
    for (const width of [384, 576]) {
      for (const test of [false, true]) {
        lines.length = 0;
        const [canvas] = test ? renderTestReceiptCanvases("80 мм", { width }, sample)
          : renderReceiptCanvases({ ...TEST_RECEIPT, ...settings }, { width, compact: true });
        assert.ok(canvas.height > 0);
        const first = lines[0], last = lines.at(-1);
        assert.equal(first.text, settings.shopName);
        assert.equal(first.x, width / 2);
        assert.equal(first.align, "center");
        assert.match(first.font, /43px/);
        variants.add(first.font);
        assert.equal(lines[1].text, test ? "Пробный чек" : "Подтверждение покупки");
        assert.equal(lines.some(row => row.text === "Точка · Север"), test);
        assert.equal(last.text, "Okvion Sales");
        assert.match(last.font, /16px/);
        assert.equal(lines.filter(row => row.text === last.text).length, 1);
      }
    }
  }
  assert.equal(variants.size, 4);
  lines.length = 0;
  const longName = "Ж".repeat(100);
  const [canvas] = renderReceiptCanvases({ ...TEST_RECEIPT, shopName: longName, showBrand: false, shopSize: "small" }, { width: 384 });
  assert.ok(canvas.height > 0);
  const headline = lines.filter(row => row.font.includes("28px"));
  assert.equal(headline.map(row => row.text).join(""), longName);
  assert.ok(headline.every(row => row.text.length * 15 <= 384 - 24));
  assert.ok(!lines.some(row => row.text === "Okvion Sales"));
});

test("станция дожидается нужных символов шрифта, при ошибке печать остаётся доступной", async t => {
  trackPrinting(t);
  const receipt = { shopName: "Кофе · Avelór", shopFont: "italic" };
  let loaded;
  document.fonts = { load: async (css, text) => { loaded = { css, text }; } };
  await prepareTitleFont(receipt);
  assert.deepEqual(loaded, { css: titleFont(receipt).css, text: receipt.shopName });
  document.fonts.load = async () => { throw new Error("offline"); };
  await assert.doesNotReject(prepareTitleFont(receipt));
});
