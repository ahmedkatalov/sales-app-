import { renderReceiptCanvases, renderTestReceiptCanvases } from "./receiptRaster.js";
import { p83Model } from "./printerModel.js";

const HEAD_WIDTH_MM = 216;
const RENDER_DOTS_PER_MM = 8;
const BUFFERED_COMMAND = 0x40;
const MEDIUM_DENSITY = 9;
const CONTINUOUS_PAPER = 3;
const BLACK_THRESHOLD = 160;
const formats = {
  a4: { label: "A4", printWidth: 72 },
  53: { label: "53 мм", printWidth: 48 },
  80: { label: "80 мм", printWidth: 72 },
};

// Pack the printer command with its payload length and reserved trailer bytes.
function command(operation, payload, flags = 0) {
  const packet = new Uint8Array(10 + payload.length);
  packet.set([0x64, operation, flags, payload.length & 0xff, payload.length >> 8]);
  packet.set(payload, 5);
  packet[packet.length - 1] = 0x9b;
  return packet;
}

export function p83BluetoothDpi(name, dpi = 0) {
  if (dpi === 203 || dpi === 300) return dpi;
  // Xprinter specifies 203 dpi for the P83. A plain model name does not imply 300 dpi.
  return /(?:^|[^a-z0-9])300[\s_-]*dpi(?=$|[^a-z0-9])/i.test(name ?? "") ? 300 : 203;
}

function getModel(name, viaUsb, dpiOverride) {
  const advertised = (name ?? "").toUpperCase();
  const model = p83Model(advertised);
  if (model === "P83CC" && !viaUsb) throw new Error("У этой версии P83CC другой режим Bluetooth-печати.");
  // Preserve the XLife USB driver's model-specific resolution.
  return {
    dpi: viaUsb ? (model === "P83" && !/\b203\s*DPI\b/.test(advertised) ? 300 : 203)
      : p83BluetoothDpi(advertised, dpiOverride),
    twoRows: model === "P83C",
    bluetoothJobId: !viaUsb && (model === "P83-D" || model === "P83CD"),
    flowPrint: model === "P83CC",
  };
}

function blankEdges(data, width, height) {
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < 8; x++) {
      if (data[(row + x) * 4] < BLACK_THRESHOLD || data[(row + width - 1 - x) * 4] < BLACK_THRESHOLD) return false;
    }
  }
  return true;
}

function encodeCanvas(canvas, paper, name, viaUsb = false, dpiOverride = 0) {
  const { dpi, twoRows, bluetoothJobId, flowPrint } = getModel(name, viaUsb, dpiOverride);
  const dotsPerMillimeter = dpi / 25.4;
  const sourceWidth = Math.round(paper.printWidth * dotsPerMillimeter / 8) * 8;
  const headWidth = Math.floor(HEAD_WIDTH_MM * dotsPerMillimeter);
  const height = Math.round(canvas.height * dotsPerMillimeter / RENDER_DOTS_PER_MM);
  const raster = document.createElement("canvas");
  raster.width = sourceWidth;
  raster.height = height;
  const context = raster.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Не удалось подготовить изображение чека для P83.");
  context.drawImage(canvas, 0, 0, sourceWidth, height);
  const { data } = context.getImageData(0, 0, sourceWidth, height);
  // Removing one empty byte on either side keeps every dot in place and makes
  // a 203 dpi, 72 mm row fit in four 20-byte BLE writes instead of five.
  const inset = !viaUsb && blankEdges(data, sourceWidth, height) ? 8 : 0;
  const width = sourceWidth - 2 * inset;
  const offset = Math.ceil((headWidth - sourceWidth) / 16) * 8 + inset;

  const start = command(0x0e, [5], BUFFERED_COMMAND);
  const end = command(0x0e, [1], BUFFERED_COMMAND);
  const feed = command(0x00, [3, 0, 0]);
  const packets = [
    command(0x41, [MEDIUM_DENSITY]),
    command(0x48, [2, CONTINUOUS_PAPER], BUFFERED_COMMAND),
  ];
  if (flowPrint) packets.push(command(0x0e, [3, 100, 0], BUFFERED_COMMAND));
  packets.push(
    start,
    command(0x43, [offset & 0xff, offset >> 8, width & 0xff, width >> 8]),
  );
  if (bluetoothJobId) {
    // P83CD requires a per-job identifier in Bluetooth mode.
    const jobId = globalThis.crypto.getRandomValues(new Uint8Array(6));
    packets.push(command(0x0e, [9, ...jobId], BUFFERED_COMMAND));
  }
  packets.push(command(0x00, [4, 0, 0])); // Bring paper back to the print head.

  const rowsPerPacket = viaUsb ? 4 : twoRows ? 2 : 1;
  const imageBand = new Uint8Array(rowsPerPacket * width / 8);
  for (let y = 0; y < height; y += rowsPerPacket) {
    const rows = Math.min(rowsPerPacket, height - y);
    imageBand.fill(0);
    for (let row = 0; row < rows; row++) {
      const start = (y + row) * sourceWidth + inset;
      const base = row * width / 8;
      for (let x = 0; x < width; x++) {
        if (data[(start + x) * 4] < BLACK_THRESHOLD) imageBand[base + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    packets.push(command(0x03, imageBand.subarray(0, rows * width / 8), BUFFERED_COMMAND));
  }

  if (bluetoothJobId) packets.push(command(0x00, [0, 80, 0]));
  if (!twoRows && !flowPrint && !bluetoothJobId) {
    // Standard P83 feeds separately. Keep ID-bound BLE jobs in one buffer.
    packets.push(end, start, feed, end);
  } else {
    packets.push(feed, end);
  }
  return packets;
}

function getPaper(format) {
  if (!Object.hasOwn(formats, format)) throw new Error("Выберите формат бумаги A4, 53 или 80 мм.");
  return formats[format];
}

function rasterOptions(paper) {
  return { width: paper.printWidth * RENDER_DOTS_PER_MM, compact: true };
}

export function encodeP83Receipt(receipt, format, deviceName, dpi = 0) {
  const paper = getPaper(format);
  const [canvas] = renderReceiptCanvases(receipt, rasterOptions(paper));
  return encodeCanvas(canvas, paper, deviceName, false, dpi);
}

export function encodeP83PrinterTest(format, deviceName, dpi = 0, receipt) {
  const paper = getPaper(format);
  const [canvas] = renderTestReceiptCanvases(paper.label, rasterOptions(paper), receipt);
  return encodeCanvas(canvas, paper, deviceName, false, dpi);
}

export function encodeP83UsbReceipt(receipt, format, deviceName) {
  const paper = getPaper(format);
  const [canvas] = renderReceiptCanvases(receipt, rasterOptions(paper));
  return encodeCanvas(canvas, paper, deviceName, true);
}

export function encodeP83UsbPrinterTest(format, deviceName, receipt) {
  const paper = getPaper(format);
  const [canvas] = renderTestReceiptCanvases(paper.label, rasterOptions(paper), receipt);
  return encodeCanvas(canvas, paper, deviceName, true);
}
