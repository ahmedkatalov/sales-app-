import { formatMoney } from "./format.js";
import { TEST_RECEIPT, TEST_RECEIPT_NOTE, TEST_RECEIPT_TITLE } from "./testReceipt.js";

const PAPER_DOTS = { 58: 384, 80: 576 };
const PAPER_WIDTH_KEY = "okvion_receipt_paper_width";
const MAX_HEIGHT = 8192;
const BAND_HEIGHT = 96;
const MARGIN = 12;
const FONT = {
  title: { css: "700 24px Arial, sans-serif", height: 31 },
  regular: { css: "400 21px Arial, sans-serif", height: 28 },
  bold: { css: "700 22px Arial, sans-serif", height: 29 },
  total: { css: "700 27px Arial, sans-serif", height: 36 },
};
const TEST_FONT = {
  title: { css: "700 29px Arial, sans-serif", height: 37 },
  regular: { css: "400 24px Arial, sans-serif", height: 32 },
  bold: { css: "700 25px Arial, sans-serif", height: 33 },
  total: { css: "700 30px Arial, sans-serif", height: 39 },
};
const quantity = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 6 });
const receiptDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
const rubles = (value) => `${formatMoney(value)} руб.`;
const tooLong = "Чек слишком длинный для Bluetooth-печати. Используйте «Печать / PDF».";
let sessionPaperWidth;

export function getReceiptPaperWidth() {
  if (sessionPaperWidth) return sessionPaperWidth;
  try {
    const savedWidth = Number(globalThis.localStorage?.getItem(PAPER_WIDTH_KEY));
    if (Object.hasOwn(PAPER_DOTS, savedWidth)) return savedWidth;
  } catch {
    // Keep the setting for this tab when storage is disabled.
  }
  return 58;
}

export function setReceiptPaperWidth(width) {
  const selected = Number(width);
  if (!Object.hasOwn(PAPER_DOTS, selected)) return;
  sessionPaperWidth = selected;
  try {
    globalThis.localStorage?.setItem(PAPER_WIDTH_KEY, String(selected));
  } catch {
    // The local selection still applies until the browser tab reloads.
  }
}

function wrapText(context, value, width, lengthError) {
  const text = String(value ?? "").trim();
  if (text.length > 2048) throw new Error(lengthError);
  if (!text) return [];
  const lines = [];
  let line = "";
  for (const word of text.split(/\s+/u)) {
    const candidate = line ? `${line} ${word}` : word;
    if (context.measureText(candidate).width <= width) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    if (context.measureText(word).width <= width) {
      line = word;
      continue;
    }
    line = "";
    for (const char of word) {
      if (line && context.measureText(line + char).width > width) {
        lines.push(line);
        line = "";
      }
      line += char;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function rasterCommands(context, width, height) {
  const rowBytes = width / 8;
  const bands = Math.ceil(height / BAND_HEIGHT);
  const result = new Uint8Array(2 + bands * 8 + rowBytes * height + 2);
  result.set([0x1b, 0x40]); // ESC @
  let output = 2;
  for (let top = 0; top < height; top += BAND_HEIGHT) {
    const rows = Math.min(BAND_HEIGHT, height - top);
    // GS v 0 takes the width in bytes and the height in dots, both little-endian.
    result.set([0x1d, 0x76, 0x30, 0, rowBytes & 0xff, rowBytes >> 8, rows & 0xff, rows >> 8], output);
    output += 8;
    const { data } = context.getImageData(0, top, width, rows);
    for (let dot = 0; dot < width * rows; dot += 1) {
      if (data[dot * 4] < 160) result[output + (dot >> 3)] |= 0x80 >> (dot & 7);
    }
    output += rowBytes * rows;
  }
  result.set([0x0a, 0x0a], output);
  return result;
}

function* renderCanvases(layout, { width, maxHeight = MAX_HEIGHT, paginate = false, compact = false, padding }) {
  const canvas = globalThis.document?.createElement("canvas");
  const context = canvas?.getContext("2d", { willReadFrequently: !paginate });
  if (!context) throw new Error("Этот браузер не смог подготовить чек. Используйте «Печать / PDF».");

  const printWidth = width - MARGIN * 2;
  const verticalMargin = compact ? 8 : MARGIN;
  const topPadding = padding?.top ?? verticalMargin;
  const bottomPadding = padding?.bottom ?? verticalMargin;
  const lineHeight = (style) => style.height - (compact ? 4 : 0);
  const pages = [];
  const lengthError = paginate ? "Чек слишком длинный для скачивания. Используйте «Печать / PDF»." : tooLong;
  let draw = [];
  let block = null;
  let y = topPadding;
  const reserve = (height) => {
    if (y + height + bottomPadding <= maxHeight) return;
    if (!paginate || pages.length >= 63) throw new Error(lengthError);
    pages.push({ draw, height: y + bottomPadding });
    y = topPadding;
    draw = [];
  };
  const place = (height, paint) => {
    if (block) {
      block.push({ height, paint });
      return;
    }
    reserve(height);
    if (paint) {
      const top = y;
      draw.push(() => paint(top));
    }
    y += height;
  };
  const keepTogether = (callback) => {
    if (!paginate) {
      callback();
      return;
    }
    block = [];
    callback();
    const lines = block;
    block = null;
    const height = lines.reduce((total, line) => total + line.height, 0);
    if (height <= maxHeight - topPadding - bottomPadding) reserve(height);
    for (const line of lines) place(line.height, line.paint);
  };
  const space = (pixels) => {
    const height = compact ? Math.ceil(pixels / 2) : pixels;
    if (paginate && !block && y + height + bottomPadding > maxHeight) return;
    place(height);
  };
  const drawText = (value, style, align, top) => {
    context.font = style.css;
    context.textAlign = align;
    const x = align === "right" ? width - MARGIN : align === "center" ? width / 2 : MARGIN;
    context.fillText(value, x, top);
  };
  const text = (value, style = FONT.regular, align = "left") => {
    context.font = style.css;
    for (const line of wrapText(context, value, printWidth, lengthError)) {
      place(lineHeight(style), (top) => drawText(line, style, align, top));
    }
  };
  const pair = (label, amount, style = FONT.regular) => {
    context.font = style.css;
    if (context.measureText(label).width + context.measureText(amount).width + MARGIN > printWidth) {
      text(label, style);
      text(amount, style, "right");
      return;
    }
    place(lineHeight(style), (top) => {
      drawText(label, style, "left", top);
      drawText(amount, style, "right", top);
    });
  };
  const rule = () => {
    const height = compact ? 10 : 18;
    if (paginate && !block && y + height + bottomPadding > maxHeight) return;
    place(height, (top) => context.fillRect(MARGIN, top + (compact ? 4 : 6), printWidth, 2));
  };
  layout({ text, pair, rule, space, keepTogether });
  pages.push({ draw, height: y + bottomPadding });

  for (const page of pages) {
    canvas.width = width;
    canvas.height = page.height;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, canvas.height);
    context.fillStyle = "#000";
    context.textBaseline = "top";
    for (const paint of page.draw) paint();
    yield canvas;
  }
}

function renderPurchaseCanvases(receipt, options, testPaperLabel) {
  if (!Array.isArray(receipt?.items)) throw new Error("Не удалось прочитать позиции покупки.");
  const font = testPaperLabel ? TEST_FONT : FONT;
  return renderCanvases(({ text, pair, rule, space, keepTogether }) => {
    text(testPaperLabel ? TEST_RECEIPT_TITLE : "Подтверждение покупки", font.title, "center");
    space(5);
    text(receipt.shopName || "Okvion Sales", font.bold, "center");
    const date = new Date(receipt.createdAt);
    const time = Number.isFinite(date.getTime()) ? ` · ${receiptDate.format(date)}` : "";
    text(`№${receipt.saleId}${time}`, font.regular, "center");
    if (receipt.employeeName) text(`Кассир · ${receipt.employeeName}`, font.regular, "center");
    if (testPaperLabel) text(`Формат бумаги · ${testPaperLabel}`, font.regular, "center");
    rule();

    for (const item of receipt.items) {
      keepTogether(() => {
        text(item.name, font.bold);
        pair(`${quantity.format(item.qty)} × ${rubles(item.price)}`, rubles(item.total), font.regular);
      });
      space(5);
    }

    keepTogether(() => {
      rule();
      if (receipt.discountAmount > 0) {
        pair("До скидки", rubles(receipt.subtotal), font.regular);
        pair("Скидка", `−${rubles(receipt.discountAmount)}`, font.regular);
      }
      pair(testPaperLabel ? "К оплате" : "Оплачено", rubles(receipt.total), font.total);
      const cash = receipt.paymentType === "cash";
      pair("Оплата", cash ? "Наличные" : "Перевод", font.regular);
      if (cash && receipt.cashGiven > 0) {
        pair("Получено", rubles(receipt.cashGiven), font.regular);
        pair("Сдача", rubles(Math.max(0, receipt.cashGiven - receipt.total)), font.regular);
      }
    });
    if (testPaperLabel) {
      rule();
      text(TEST_RECEIPT_NOTE, font.regular, "center");
    }
  }, options);
}

export function renderReceiptCanvases(receipt, options) {
  return renderPurchaseCanvases(receipt, options);
}

export function renderTestReceiptCanvases(paperLabel, options) {
  return renderPurchaseCanvases(TEST_RECEIPT, {
    ...options,
    compact: false,
    // At 8 dots/mm this leaves 5 mm above the title and 12 mm below the footer.
    padding: { top: 40, bottom: 96 },
  }, paperLabel);
}

function bluetoothOptions(paperWidth) {
  const width = PAPER_DOTS[paperWidth];
  if (!Number.isInteger(width)) throw new Error("Выберите ширину чековой ленты 58 или 80 мм.");
  return { width };
}

export function encodeBluetoothReceipt(receipt, paperWidth) {
  const [canvas] = renderReceiptCanvases(receipt, bluetoothOptions(paperWidth));
  return rasterCommands(canvas.getContext("2d"), canvas.width, canvas.height);
}

export function encodeBluetoothPrinterTest(paperWidth) {
  const [canvas] = renderTestReceiptCanvases(`${paperWidth} мм`, bluetoothOptions(paperWidth));
  return rasterCommands(canvas.getContext("2d"), canvas.width, canvas.height);
}
