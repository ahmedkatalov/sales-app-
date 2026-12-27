import test from "node:test";
import assert from "node:assert/strict";

test("Android восстанавливает USB, печатает одним заданием и использует Classic вместо BLE", async t => {
  const saved = new Map([
    ["okvion_receipt_export", JSON.stringify({ printer: "p83", transport: "usb" })],
  ]);
  const requests = [];
  let answer = { ok: true, connected: true, name: "P83" };
  const bridge = {
    postMessage(text) {
      const request = JSON.parse(text);
      requests.push(request);
      const reply = { ...answer, id: request.id };
      queueMicrotask(() => bridge.onmessage({ data: JSON.stringify(reply) }));
    },
  };
  const fakeWindow = Object.assign(new EventTarget(), { OkvionNative: bridge, setTimeout, clearTimeout });
  for (const [key, value] of Object.entries({
    window: fakeWindow,
    document: Object.assign(new EventTarget(), { hidden: false }),
    localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  const usb = await import("../src/utils/p83UsbPrinter.js");
  const bt = await import("../src/utils/bluetoothPrinter.js");
  const { setReceiptExportSettings } = await import("../src/utils/receiptExport.js");
  usb.setP83UsbAutoReconnect(true);
  bt.setBluetoothPrinterAutoReconnect(true);
  assert.equal(await usb.restoreP83UsbPrinter(), true);
  assert.deepEqual(requests.map(r => [r.action, r.transport]), [["restore", "usb"]]);
  assert.equal(usb.getP83UsbPrinterSnapshot().deviceName, "P83");
  assert.equal(await usb.connectP83UsbPrinter(), true);
  assert.equal(requests.length, 1);
  const job = usb.sendP83UsbPrinterData([Uint8Array.of(0, 0xff), Uint8Array.of(5, 6)]);
  assert.equal(usb.getP83UsbPrinterSnapshot().printing, true);
  await assert.rejects(usb.sendP83UsbPrinterData([Uint8Array.of(1)]), /предыдущей/);
  await job;
  assert.equal(usb.getP83UsbPrinterSnapshot().printing, false);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].action, "print");
  assert.equal(requests[1].data, "AP8FBg==");
  answer = { ok: true, connected: false };
  await usb.disconnectP83UsbPrinter({ pauseReconnect: true });
  assert.equal(await usb.restoreP83UsbPrinter(), false);
  assert.equal(requests.at(-1).action, "disconnect");

  setReceiptExportSettings({ printer: "p83", transport: "bluetooth" });
  assert.equal(await bt.restoreBluetoothPrinter(), false);
  assert.equal(await bt.connectBluetoothPrinter("p83"), false);
  assert.equal(requests.length, 3);
  setReceiptExportSettings({ printer: "system", transport: "bluetooth" });
  answer = { ok: true, connected: true, name: "Classic Printer" };
  assert.equal(await bt.connectBluetoothPrinter("system"), true);
  assert.equal(requests.at(-1).action, "connect");
  assert.equal(requests.at(-1).transport, "bluetooth");
  const bytes = Uint8Array.from({ length: 128 * 1024 }, (_, i) => i % 256);
  await bt.sendBluetoothPrinterData(bytes);
  assert.equal(requests.at(-1).transport, "bluetooth");
  assert.deepEqual(Uint8Array.from(atob(requests.at(-1).data), c => c.charCodeAt(0)), bytes);
  answer = { ok: false, connected: false, error: "Нет связи" };
  await assert.rejects(bt.sendBluetoothPrinterData(bytes), /Нет связи/);
  assert.equal(bt.getBluetoothPrinterSnapshot().status, "disconnected");
  assert.equal(bt.getBluetoothPrinterSnapshot().printing, false);
  assert.equal(requests.filter(r => r.action === "print").length, 3);
  answer = { ok: true, connected: true, name: "Classic Printer" };
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(await bt.restoreBluetoothPrinter(), true);
  assert.equal(requests.at(-1).action, "restore");
  assert.equal(requests.at(-1).transport, "bluetooth");
  assert.equal(requests.filter(r => r.action === "print").length, 3);
});
