import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

// Имитируем только интерфейсы браузера. Бумагу, скорость и протокол
// конкретной модели проверяют пробным чеком на терминале.
test("касса восстанавливает сохранённый P83 без выбора устройства и уважает ручное отключение", async t => {
  const identity = { vendorId: 0x2d84, productId: 1, productName: "Xprinter P83", serialNumber: "test" };
  const settings = new Map([
    ["okvion_receipt_export", JSON.stringify({ printer: "p83", transport: "usb" })],
    ["okvion.p83UsbDevice", JSON.stringify(identity)],
    ["okvion.bluetoothPrinters", JSON.stringify({ p83: { id: "ble-test" } })],
  ]);
  let prompts = 0, opens = 0, transfers = 0, usbReady = false, bleReady = false;
  const requestDevice = async () => { prompts++; throw new Error("Unexpected chooser"); };
  const alternate = { alternateSetting: 0, interfaceClass: 7, endpoints: [{ type: "bulk", direction: "out", endpointNumber: 3 }] };
  const configuration = { configurationValue: 1, interfaces: [{ interfaceNumber: 1, alternate, alternates: [alternate] }] };
  const printer = {
    ...identity, configuration, configurations: [configuration], opened: false,
    async open() { opens++; this.opened = true; },
    async close() { this.opened = false; },
    async claimInterface(id) { assert.equal(id, 1); },
    async controlTransferIn() { return null; },
    async transferOut(endpoint, bytes) {
      assert.equal(endpoint, 3);
      transfers++;
      return { status: "ok", bytesWritten: bytes.length };
    },
  };
  const blePrinter = Object.assign(new EventTarget(), {
    id: "ble-test", name: "Xprinter P83",
    gatt: {
      connected: false,
      async connect() { this.connected = true; return this; },
      disconnect() { this.connected = false; },
      async getPrimaryService() {
        return { async getCharacteristic() {
          return { properties: { write: true }, async writeValueWithResponse() {}, async startNotifications() {} };
        } };
      },
    },
  });
  const usb = Object.assign(new EventTarget(), { requestDevice, getDevices: async () => usbReady ? [printer] : [] });
  const bluetooth = Object.assign(new EventTarget(), { requestDevice, getDevices: async () => bleReady ? [blePrinter] : [] });
  const timers = new Set();
  const fakeWindow = Object.assign(new EventTarget(), {
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  const fakeDocument = Object.assign(new EventTarget(), { hidden: false });
  for (const [key, value] of Object.entries({
    navigator: { usb, bluetooth }, document: fakeDocument, window: fakeWindow,
    localStorage: { getItem: key => settings.get(key) ?? null, setItem: (key, v) => settings.set(key, v) },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  const cable = await import("../src/utils/p83UsbPrinter.js");
  const ble = await import("../src/utils/bluetoothPrinter.js");
  const { setReceiptExportSettings } = await import("../src/utils/receiptExport.js");
  const { watchCashRegisterPrinter } = await import("../src/utils/receiptPrinterStartup.js");
  cable.setP83UsbAutoReconnect(true);
  ble.setBluetoothPrinterAutoReconnect(true);
  const stop = watchCashRegisterPrinter();
  await setImmediate();
  assert.equal(cable.getP83UsbPrinterSnapshot().reconnect.status, "waiting");
  usbReady = true;
  for (const retry of timers) retry();
  await setImmediate();
  assert.equal(cable.getP83UsbPrinterSnapshot().status, "connected");
  assert.equal(opens, 1);
  assert.equal(transfers, 0);
  await cable.sendP83UsbPrinterData([Uint8Array.of(1, 2, 3)]);
  assert.equal(transfers, 1);
  assert.equal(cable.getP83UsbPrinterSnapshot().printing, false);
  await cable.disconnectP83UsbPrinter({ pauseReconnect: true });
  assert.equal(await cable.restoreP83UsbPrinter(), false);
  assert.equal(opens, 1);
  stop();
  assert.equal(timers.size, 0);

  setReceiptExportSettings({ printer: "p83", transport: "bluetooth" });
  const stopBLE = watchCashRegisterPrinter();
  await setImmediate();
  assert.equal(ble.getBluetoothPrinterRestoreState().needsPermission, true);
  bleReady = true;
  fakeDocument.hidden = true;
  fakeDocument.dispatchEvent(new Event("visibilitychange"));
  assert.equal(timers.size, 0);
  fakeDocument.hidden = false;
  fakeDocument.dispatchEvent(new Event("visibilitychange"));
  await setImmediate();
  assert.equal(ble.getBluetoothPrinterSnapshot().status, "connected");
  assert.equal(ble.getBluetoothPrinterRestoreState().needsPermission, false);
  ble.disconnectBluetoothPrinter({ pauseReconnect: true });
  assert.equal(await ble.restoreBluetoothPrinter(), false);
  assert.equal(prompts, 0);
  stopBLE();
  assert.equal(timers.size, 0);
});
