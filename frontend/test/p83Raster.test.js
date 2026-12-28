import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeP83PrinterTest, encodeP83Receipt, encodeP83UsbPrinterTest, encodeP83UsbReceipt, p83BluetoothDpi,
} from "../src/utils/p83Receipt.js";
import { TEST_RECEIPT } from "../src/utils/testReceipt.js";

// Inject known pixels after layout and scaling to check raster geometry independently
// of the OS font renderer. The production encoder supplies the width and height.
function mockRaster(t, paint) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  const context = {
    fillRect() {}, fillText() {}, drawImage() {},
    measureText(text) { return { width: text.length * 8 }; },
    getImageData(_x, _y, width, height) {
      const data = new Uint8ClampedArray(width * height * 4).fill(255);
      paint((x, y, red = 0) => { data[(y * width + x) * 4] = red; }, width, height);
      return { data };
    },
  };
  const document = { createElement: () => ({ getContext: () => context }) };
  Object.defineProperty(globalThis, "document", { value: document, configurable: true });
  t.after(() => saved ? Object.defineProperty(globalThis, "document", saved) : Reflect.deleteProperty(globalThis, "document"));
}

function decode(frames) {
  for (const packet of frames) {
    assert.equal(packet[0], 0x64);
    assert.equal(packet[3] + packet[4] * 256, packet.length - 10);
    assert.equal(packet.at(-1), 0x9b);
  }
  const position = frames.find(packet => packet[1] === 0x43);
  const offset = position[5] + position[6] * 256;
  const width = position[7] + position[8] * 256;
  const raster = frames.filter(packet => packet[1] === 0x03);
  return { offset, width, raster };
}

const start = [0x0e, 0x40, 5], end = [0x0e, 0x40, 1], feed = [0, 0, 3, 0, 0];
function ending(frames) {
  return frames.slice(frames.findLastIndex(packet => packet[1] === 3) + 1)
    .map(packet => [packet[1], packet[2], ...packet.subarray(5, -5)]);
}

test("P83 BLE выбирает 203 dpi по умолчанию и учитывает явное разрешение", () => {
  for (const name of [undefined, "P83", "P83_203dpi", "P83 1300dpi", "P83-300"]) {
    assert.equal(p83BluetoothDpi(name), 203);
  }
  for (const name of ["P83_300dpi", "XP-P83 300 DPI", "P83C-300dpi_BT"]) {
    assert.equal(p83BluetoothDpi(name), 300);
    assert.equal(p83BluetoothDpi(name, 203), 203);
  }
  assert.equal(p83BluetoothDpi("P83", 300), 300);
  assert.equal(p83BluetoothDpi("P83", 999), 203);
});

test("пустые края P83 удаляются симметрично, положение точек и подача бумаги сохранены", t => {
  let sourceHeight;
  mockRaster(t, (dot, width, height) => {
    sourceHeight = height;
    dot(0, 0, 160);
    dot(8, 0, 159);
    dot(width - 9, height - 1);
  });
  const frames = encodeP83Receipt(TEST_RECEIPT, "80", "P83");
  const { offset, width, raster } = decode(frames);
  assert.equal(width, 560);
  assert.equal(offset, 584);
  assert.equal(raster.length, sourceHeight);
  assert.ok(raster.every(frame => frame.length === 80));
  assert.equal(raster[0][5], 0x80);
  assert.equal(raster.at(-1).at(-6), 1);
  assert.ok(raster[1].subarray(5, -5).every(byte => !byte));
  assert.deepEqual(ending(frames), [end, start, feed, end]);
  assert.equal(decode(encodeP83PrinterTest("a4", "P83", 300)).width, 832);
  assert.equal(decode(encodeP83Receipt(TEST_RECEIPT, "80", "P83_300dpi", 203)).width, 560);
  assert.equal(decode(encodeP83PrinterTest("53", "P83")).width, 368);
});

test("хотя бы одна тёмная точка с любого края запрещает обрезку всего чека", t => {
  let left = true;
  mockRaster(t, (dot, width, height) => dot(left ? 7 : width - 8, height - 1, 159));
  for (left of [true, false]) {
    const { offset, width, raster } = decode(encodeP83PrinterTest("80", "P83"));
    assert.equal(offset, 576);
    assert.equal(width, 576);
    assert.equal(raster.at(-1).at(left ? 5 : -6), left ? 1 : 0x80);
  }
});

test("P83C сохраняет две строки в пакете, P83-D и P83CD подают бумагу в задании со своим ID", t => {
  let height;
  mockRaster(t, (dot, width, rows) => {
    height = rows;
    dot(8, 0);
    dot(width - 9, 1);
    dot(9, rows - 1);
  });
  const c = encodeP83PrinterTest("80", "P83C");
  const { raster } = decode(c);
  assert.equal(raster.length, Math.ceil(height / 2));
  assert.equal(raster[0].length, 150);
  assert.equal(raster[0][5], 0x80);
  assert.equal(raster[0].at(-6), 1);
  assert.equal(raster.at(-1)[height % 2 ? 5 : 75], 0x40);
  assert.deepEqual(ending(c), [feed, end]);
  for (const name of ["P83-D", "XLife_P83CD"]) {
    const frames = encodeP83Receipt(TEST_RECEIPT, "80", name);
    assert.equal(frames.filter(packet => packet[1] === 0x0e && packet[5] === 9).length, 1);
    assert.deepEqual(ending(frames), [[0, 0, 0, 80, 0], feed, end]);
  }
  assert.throws(() => encodeP83PrinterTest("80", "P83CC"), /Bluetooth/);
});

test("USB сохраняет прежнюю ширину, размер пакетов и окончание задания", t => {
  mockRaster(t, () => {});
  for (const name of ["P83", "P83 203 DPI", "P83C", "P83CD", "P83-D", "P83CC"]) {
    const frames = encodeP83UsbReceipt(TEST_RECEIPT, "80", name);
    const { offset, width, raster } = decode(frames);
    assert.equal(width, name === "P83" ? 848 : 576);
    assert.equal(offset, name === "P83" ? 856 : 576);
    assert.equal(raster[0].length, width * 4 / 8 + 10);
    assert.deepEqual(ending(frames), ["P83C", "P83CC"].includes(name) ? [feed, end] : [end, start, feed, end]);
  }
  assert.equal(decode(encodeP83UsbPrinterTest("53", "P83C")).width, 384);
});
