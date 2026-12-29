import { renderReceiptCanvases, renderTestReceiptCanvases } from "./receiptRaster.js";
import { prepareTitleFont } from "./receiptAppearance.js";
import { pointTestReceipt } from "./testReceipt.js";

const PIXELS_PER_MM = 8;
const POINTS_PER_MM = 72 / 25.4;
const paperFormats = {
  a4: { width: 210, height: 297, marginTop: 12, receiptWidth: 72, scale: 1.25 },
  53: { width: 53, height: 180, marginTop: 0, receiptWidth: 48, roll: true },
  58: { width: 58, height: 180, marginTop: 0, receiptWidth: 48, roll: true },
  80: { width: 80, height: 180, marginTop: 0, receiptWidth: 72, roll: true },
};

function getPaper(format) {
  const key = String(format).toLowerCase();
  if (!Object.hasOwn(paperFormats, key)) throw new Error("Выберите поддерживаемый формат бумаги.");
  return paperFormats[key];
}

function rendererOptions(paper) {
  return {
    width: paper.receiptWidth * PIXELS_PER_MM,
    maxHeight: Math.floor((paper.height - 2 * paper.marginTop) * PIXELS_PER_MM / (paper.scale ?? 1)),
    paginate: true,
  };
}

function encodeCanvas(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob?.type === "image/jpeg" && blob.size) resolve(blob);
      else reject(new Error("Не удалось подготовить PDF. Используйте «Печать / PDF»."));
    }, "image/jpeg", .95);
  });
}

const points = (millimeters) => (millimeters * POINTS_PER_MM).toFixed(3);

async function writeReceiptPdf(canvases, paper) {
  // Embed bitmap pages so Cyrillic prints in the same font on browser and printer apps.
  const pages = [];
  for (const canvas of canvases) {
    const image = await encodeCanvas(canvas);
    pages.push({ image, width: canvas.width, height: canvas.height });
  }
  const encoder = new TextEncoder();
  const parts = [];
  const offsets = [0];
  let length = 0;
  const append = (part) => {
    const data = typeof part === "string" ? encoder.encode(part) : part;
    parts.push(data);
    length += data instanceof Blob ? data.size : data.byteLength;
  };
  const object = (number, ...body) => {
    offsets[number] = length;
    append(`${number} 0 obj\n`);
    for (const part of body) append(part);
    append("\nendobj\n");
  };

  append("%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  const pageRefs = pages.map((_, index) => `${3 + index * 3} 0 R`);
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pageRefs.join(" ")}] >>`);
  for (const [index, page] of pages.entries()) {
    const pageNumber = 3 + index * 3;
    const imageNumber = pageNumber + 1;
    const contentsNumber = pageNumber + 2;
    const outputScale = (paper.scale ?? 1) / PIXELS_PER_MM;
    const imageWidth = page.width * outputScale;
    const imageHeight = page.height * outputScale;
    const pageHeight = paper.roll ? imageHeight : paper.height;
    const x = (paper.width - imageWidth) / 2;
    const y = pageHeight - paper.marginTop - imageHeight;
    const drawing = `q\n${points(imageWidth)} 0 0 ${points(imageHeight)} ${points(x)} ${points(y)} cm\n/Receipt Do\nQ\n`;
    object(pageNumber, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${points(paper.width)} ${points(pageHeight)}] /Resources << /XObject << /Receipt ${imageNumber} 0 R >> >> /Contents ${contentsNumber} 0 R >>`);
    object(imageNumber, `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.image.size} >>\nstream\n`, page.image, "\nendstream");
    object(contentsNumber, `<< /Length ${drawing.length} >>\nstream\n`, drawing, "endstream");
  }

  // The PDF cross-reference table records byte offsets, including binary image streams.
  const xref = length;
  append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1)) append(`${String(offset).padStart(10, "0")} 00000 n \n`);
  append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: "application/pdf" });
}

export async function buildReceiptPdf(receipt, format = "a4") {
  const paper = getPaper(format);
  await prepareTitleFont(receipt);
  return writeReceiptPdf(renderReceiptCanvases(receipt, rendererOptions(paper)), paper);
}

export async function buildTestReceiptPdf(format, label, receipt = pointTestReceipt()) {
  const paper = getPaper(format);
  await prepareTitleFont(receipt);
  return writeReceiptPdf(renderTestReceiptCanvases(label, rendererOptions(paper), receipt), paper);
}
