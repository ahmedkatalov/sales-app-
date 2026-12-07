import { formatMoney } from "./format.js";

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
const quantity = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 6 });
const receiptDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
const rubles = (value) => `${formatMoney(value)} ₽`;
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

function wrapText(context, value, width) {
  const text = String(value ?? "").trim();
  if (text.length > 2048) throw new Error(tooLong);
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

function renderRaster(paperWidth, layout) {
  const width = PAPER_DOTS[paperWidth];
  if (!Number.isInteger(width)) throw new Error("Выберите ширину чековой ленты 58 или 80 мм.");
  const canvas = globalThis.document?.createElement("canvas");
  const context = canvas?.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Этот браузер не смог подготовить чек для Bluetooth-печати. Используйте «Печать / PDF».");

  const printWidth = width - MARGIN * 2;
  const draw = [];
  let y = MARGIN;
  const advance = (pixels) => {
    y += pixels;
    if (y + MARGIN > MAX_HEIGHT) throw new Error(tooLong);
  };
  const drawText = (value, style, align, top) => {
    draw.push(() => {
      context.font = style.css;
      context.textAlign = align;
      const x = align === "right" ? width - MARGIN : align === "center" ? width / 2 : MARGIN;
      context.fillText(value, x, top);
    });
  };
  const text = (value, style = FONT.regular, align = "left") => {
    context.font = style.css;
    for (const line of wrapText(context, value, printWidth)) {
      drawText(line, style, align, y);
      advance(style.height);
    }
  };
  const pair = (label, amount, style = FONT.regular) => {
    context.font = style.css;
    if (context.measureText(label).width + context.measureText(amount).width + MARGIN > printWidth) {
      text(label, style);
      text(amount, style, "right");
      return;
    }
    drawText(label, style, "left", y);
    drawText(amount, style, "right", y);
    advance(style.height);
  };
  const rule = () => {
    advance(6);
    const top = y;
    draw.push(() => context.fillRect(MARGIN, top, printWidth, 2));
    advance(12);
  };
  layout({ text, pair, rule, space: advance });

  canvas.width = width;
  canvas.height = y + MARGIN;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, canvas.height);
  context.fillStyle = "#000";
  context.textBaseline = "top";
  for (const paint of draw) paint();

  return rasterCommands(context, width, canvas.height);
}

export function encodeBluetoothReceipt(receipt, paperWidth) {
  if (!Array.isArray(receipt?.items)) throw new Error("Не удалось прочитать позиции покупки.");
  return renderRaster(paperWidth, ({ text, pair, rule, space }) => {
    text("Подтверждение покупки", FONT.title, "center");
    space(5);
    text(receipt.shopName || "Okvion Sales", FONT.bold, "center");
    const date = new Date(receipt.createdAt);
    const time = Number.isFinite(date.getTime()) ? ` · ${receiptDate.format(date)}` : "";
    text(`№${receipt.saleId}${time}`, FONT.regular, "center");
    rule();

    for (const item of receipt.items) {
      text(item.name, FONT.bold);
      pair(`${quantity.format(item.qty)} × ${rubles(item.price)}`, rubles(item.total));
      space(5);
    }
    rule();

    if (receipt.discountAmount > 0) {
      pair("До скидки", rubles(receipt.subtotal));
      pair("Скидка", `−${rubles(receipt.discountAmount)}`);
    }
    pair("Оплачено", rubles(receipt.total), FONT.total);
    const cash = receipt.paymentType === "cash";
    pair("Оплата", cash ? "Наличные" : "Перевод");
    if (cash && receipt.cashGiven > 0) {
      pair("Получено", rubles(receipt.cashGiven));
      pair("Сдача", rubles(Math.max(0, receipt.cashGiven - receipt.total)));
    }
  });
}

export function encodeBluetoothPrinterTest(paperWidth) {
  return renderRaster(paperWidth, ({ text, pair, rule }) => {
    text("Okvion Sales", FONT.title, "center");
    text("Пробный чек", FONT.bold, "center");
    rule();
    pair("Чековая лента", `${paperWidth} мм`);
    pair("Пример суммы", "123,45 ₽");
  });
}
