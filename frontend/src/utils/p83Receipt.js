import { renderReceiptCanvases, renderTestReceiptCanvases } from "./receiptRaster.js";
import { p83Model } from "./printerModel.js";

const HEAD_WIDTH_MM = 216;
const RENDER_DOTS_PER_MM = 8;
const BUFFERED_COMMAND = 0x40;
const MEDIUM_DENSITY = 9;
const CONTINUOUS_PAPER = 3;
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

function getModel(name, viaUsb) {
  const advertised = (name ?? "").toUpperCase();
  const model = p83Model(advertised);
  if (model === "P83CC" && !viaUsb) throw new Error("У этой версии P83CC другой режим Bluetooth-печати.");
  // Match the resolution in the XLife driver. Unidentified 203 dpi units use the product specification.
  return {
    dpi: model === "P83" && !/\b203\s*DPI\b/.test(advertised) ? 300 : 203,
    twoRows: model === "P83C",
    bluetoothJobId: !viaUsb && (model === "P83-D" || model === "P83CD"),
    flowPrint: model === "P83CC",
  };
}

function encodeCanvas(canvas, paper, name, viaUsb = false) {
  const { dpi, twoRows, bluetoothJobId, flowPrint } = getModel(name, viaUsb);
  const dotsPerMillimeter = dpi / 25.4;
  const width = Math.round(paper.printWidth * dotsPerMillimeter / 8) * 8;
  const headWidth = Math.floor(HEAD_WIDTH_MM * dotsPerMillimeter);
  const offset = Math.ceil((headWidth - width) / 16) * 8;
  const height = Math.round(canvas.height * dotsPerMillimeter / RENDER_DOTS_PER_MM);
  const raster = document.createElement("canvas");
  raster.width = width;
  raster.height = height;
  const context = raster.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Не удалось подготовить изображение чека для P83.");
  context.drawImage(canvas, 0, 0, width, height);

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

  const { data } = context.getImageData(0, 0, width, height);
  const rowsPerPacket = viaUsb ? 4 : twoRows ? 2 : 1;
  const imageBand = new Uint8Array(rowsPerPacket * width / 8);
  for (let y = 0; y < height; y += rowsPerPacket) {
    const dots = Math.min(rowsPerPacket, height - y) * width;
    const firstPixel = y * width;
    imageBand.fill(0);
    for (let dot = 0; dot < dots; dot += 1) {
      if (data[(firstPixel + dot) * 4] < 160) imageBand[dot >> 3] |= 0x80 >> (dot & 7);
    }
    packets.push(command(0x03, imageBand.subarray(0, dots / 8), BUFFERED_COMMAND));
  }

  if (bluetoothJobId) packets.push(command(0x00, [0, 80, 0]));
  if (viaUsb && !twoRows && !flowPrint) {
    // The XLife USB driver uses a separate paper-feed job for these models.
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

export function encodeP83Receipt(receipt, format, deviceName) {
  const paper = getPaper(format);
  const [canvas] = renderReceiptCanvases(receipt, rasterOptions(paper));
  return encodeCanvas(canvas, paper, deviceName);
}

export function encodeP83PrinterTest(format, deviceName) {
  const paper = getPaper(format);
  const [canvas] = renderTestReceiptCanvases(paper.label, rasterOptions(paper));
  return encodeCanvas(canvas, paper, deviceName);
}

export function encodeP83UsbReceipt(receipt, format, deviceName) {
  const paper = getPaper(format);
  const [canvas] = renderReceiptCanvases(receipt, rasterOptions(paper));
  return encodeCanvas(canvas, paper, deviceName, true);
}

export function encodeP83UsbPrinterTest(format, deviceName) {
  const paper = getPaper(format);
  const [canvas] = renderTestReceiptCanvases(paper.label, rasterOptions(paper));
  return encodeCanvas(canvas, paper, deviceName, true);
}
