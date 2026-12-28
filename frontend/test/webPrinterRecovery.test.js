import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

function usbPrinter(identity) {
  const alternate = {
    alternateSetting: 0, interfaceClass: 7,
    endpoints: [{ type: "bulk", direction: "out", endpointNumber: 1 }],
  };
  const configuration = { configurationValue: 1, interfaces: [{ interfaceNumber: 0, alternate, alternates: [alternate] }] };
  return {
    ...identity, configuration, configurations: [configuration], opens: 0, writes: 0, opened: false,
    async open() { this.opens++; this.opened = true; },
    async close() { this.opened = false; },
    async claimInterface() {},
    async controlTransferIn() { return null; },
    async transferOut() { this.writes++; return { status: "ok", bytesWritten: 1 }; },
  };
}

function blePrinter(id) {
  const device = Object.assign(new EventTarget(), { id, name: "Printer", opens: 0, writes: 0 });
  device.gatt = {
    connected: false,
    async connect() { device.opens++; this.connected = true; return this; },
    disconnect() { this.connected = false; },
    async getPrimaryService() {
      return { async getCharacteristic() {
        return { properties: { write: true }, async writeValueWithResponse() { device.writes++; } };
      } };
    },
  };
  return device;
}

test("автовосстановление в открытой кассе не запрашивает доступ и не повторяет чек", async t => {
  const identity = { vendorId: 123, productId: 456, productName: "Printer", serialNumber: "" };
  const settings = new Map([
    ["okvion_receipt_export", JSON.stringify({ printer: "usb-escpos", transport: "usb" })],
    ["okvion.escPosUsbDevice", JSON.stringify(identity)],
    ["okvion.bluetoothPrinters", JSON.stringify({ system: { id: "chosen" } })],
  ]);
  let prompts = 0;
  const requestDevice = async () => { prompts++; throw new DOMException("Cancelled", "NotFoundError"); };
  const usb = Object.assign(new EventTarget(), { requestDevice, getDevices: async () => [] });
  const bluetooth = Object.assign(new EventTarget(), { requestDevice, getDevices: async () => [] });
  const timers = new Map();
  const fakeWindow = Object.assign(new EventTarget(), {
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  const tick = async () => {
    assert.equal(timers.size, 1, "должен работать только один таймер");
    const [[run, delay]] = timers;
    timers.delete(run);
    run();
    await setImmediate();
    return delay;
  };
  for (const [key, value] of Object.entries({
    navigator: { usb, bluetooth }, document: Object.assign(new EventTarget(), { hidden: false }), window: fakeWindow,
    localStorage: { getItem: key => settings.get(key), setItem: (key, v) => settings.set(key, v) },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  const cable = await import("../src/utils/p83UsbPrinter.js");
  const ble = await import("../src/utils/bluetoothPrinter.js");
  const { setReceiptExportSettings } = await import("../src/utils/receiptExport.js");
  const { watchCashRegisterPrinter } = await import("../src/utils/receiptPrinterStartup.js");
  const attach = device => usb.dispatchEvent(Object.assign(new Event("connect"), { device }));
  cable.setP83UsbAutoReconnect(true);
  ble.setBluetoothPrinterAutoReconnect(true);
  await setImmediate();

  await t.test("одинаковые USB-принтеры, ручной выбор, отмена и обрыв при передаче", async () => {
    const first = usbPrinter(identity);
    const second = usbPrinter(identity);
    usb.getDevices = async () => [first, second];
    attach(second);
    await setImmediate();
    assert.equal(cable.getP83UsbPrinterSnapshot().reconnect.status, "ambiguous");
    assert.equal(first.opens + second.opens, 0);
    assert.equal(prompts, 0);

    const choice = Promise.withResolvers();
    usb.requestDevice = () => choice.promise;
    const choosing = cable.connectP83UsbPrinter("usb-escpos", { chooseDevice: true });
    assert.equal(await cable.restoreP83UsbPrinter(), false);
    choice.resolve(second);
    assert.equal(await choosing, true);
    const selected = cable.getP83UsbPrinterSnapshot().deviceId;
    assert.ok(selected);
    usb.requestDevice = requestDevice;
    assert.equal(await cable.connectP83UsbPrinter("usb-escpos", { chooseDevice: true }), false);
    assert.equal(prompts, 1);
    assert.equal(cable.getP83UsbPrinterSnapshot().status, "connected");
    assert.equal(second.opens, 1);

    await assert.rejects(cable.sendP83UsbPrinterData(Uint8Array.of(1, 2), "usb-escpos"), /прервалась/);
    assert.equal(cable.getP83UsbPrinterSnapshot().printing, false);
    usb.getDevices = async () => [second];
    attach(second);
    assert.equal(await cable.restoreP83UsbPrinter(), true);
    assert.equal(cable.getP83UsbPrinterSnapshot().deviceId, selected);
    assert.equal(second.opens, 2);
    assert.equal(second.writes, 1);
    assert.equal(first.opens, 0);
    second.opened = false;
    usb.getDevices = async () => [];
    assert.equal(await cable.restoreP83UsbPrinter(), false);
    assert.equal(cable.getP83UsbPrinterSnapshot().status, "disconnected");
    usb.getDevices = async () => [first];
    attach(first);
    await setImmediate();
    assert.equal(cable.getP83UsbPrinterSnapshot().reconnect.status, "ambiguous");
    assert.equal(first.opens, 0);
    usb.requestDevice = async () => first;
    assert.equal(await cable.connectP83UsbPrinter("usb-escpos", { chooseDevice: true }), true);
    assert.notEqual(cable.getP83UsbPrinterSnapshot().deviceId, selected);
    await cable.disconnectP83UsbPrinter();
    assert.equal(cable.getP83UsbPrinterSnapshot().deviceId, "");
  });

  await t.test("отказ в доступе к USB сохраняется при переподключении кабеля", async () => {
    const denied = usbPrinter(identity);
    usb.getDevices = async () => { throw new DOMException("Denied", "SecurityError"); };
    assert.equal(await cable.restoreP83UsbPrinter(), false);
    assert.equal(cable.getP83UsbPrinterSnapshot().reconnect.status, "permission-denied");
    usb.getDevices = async () => [denied];
    attach(denied);
    await setImmediate();
    assert.equal(denied.opens, 0);
    assert.equal(prompts, 1);
  });

  await t.test("позднее включение BLE, сон и ручная пауза", async () => {
    setReceiptExportSettings({ printer: "system", transport: "bluetooth" });
    const printer = blePrinter("chosen"), other = blePrinter("other");
    bluetooth.getDevices = async () => [other];
    const stop = watchCashRegisterPrinter();
    await setImmediate();
    for (let i = 0; i < 6; i++) await tick();
    assert.equal(other.opens, 0);
    bluetooth.getDevices = async () => [other, printer];
    assert.equal(await tick(), 15000);
    assert.equal(printer.opens, 1);
    assert.equal(ble.getBluetoothPrinterSnapshot().deviceId, "chosen");
    await ble.sendBluetoothPrinterData(Uint8Array.of(1, 2));
    await tick();
    assert.equal(printer.opens, 1);

    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(timers.size, 0);
    printer.gatt.disconnect();
    bluetooth.getDevices = async () => [];
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await setImmediate();
    assert.equal(ble.getBluetoothPrinterSnapshot().status, "disconnected");
    bluetooth.getDevices = async () => [printer];
    await tick();
    assert.equal(printer.opens, 2);
    assert.equal(printer.writes, 1);
    ble.disconnectBluetoothPrinter({ pauseReconnect: true });
    await tick();
    assert.equal(printer.opens, 2);
    assert.equal(prompts, 1);
    stop();
    assert.equal(timers.size, 0);
  });

  await t.test("запоздавший поиск не мешает ручному выбору и не возобновляет таймер после ухода", async () => {
    const old = blePrinter("chosen"), next = blePrinter("next");
    bluetooth.requestDevice = async () => old;
    assert.equal(await ble.connectBluetoothPrinter("system", { chooseDevice: true }), true);
    ble.disconnectBluetoothPrinter();
    const listing = Promise.withResolvers();
    bluetooth.getDevices = () => listing.promise;
    const stop = watchCashRegisterPrinter();
    stop();
    bluetooth.requestDevice = async () => next;
    assert.equal(await ble.connectBluetoothPrinter("system", { chooseDevice: true }), true);
    listing.resolve([old]);
    await setImmediate();
    assert.equal(old.opens, 1);
    assert.equal(next.opens, 1);
    assert.equal(next.gatt.connected, true);
    assert.equal(timers.size, 0);
    ble.disconnectBluetoothPrinter({ pauseReconnect: true });
  });

  await t.test("таймаут записи не блокирует следующую продажу и не дублирует данные", async t => {
    const usbDevice = usbPrinter(identity);
    const pending = Promise.withResolvers();
    usbDevice.transferOut = function () { this.writes++; return pending.promise; };
    setReceiptExportSettings({ printer: "usb-escpos", transport: "usb" });
    usb.requestDevice = async () => usbDevice;
    usb.getDevices = async () => [usbDevice];
    assert.equal(await cable.connectP83UsbPrinter("usb-escpos", { chooseDevice: true }), true);
    let expire;
    t.mock.method(globalThis, "setTimeout", fn => { expire = fn; });
    const sending = cable.sendP83UsbPrinterData(Uint8Array.of(1), "usb-escpos");
    expire();
    await assert.rejects(sending, /прервалась/);
    assert.equal(cable.getP83UsbPrinterSnapshot().printing, false);
    assert.equal(await cable.connectP83UsbPrinter("usb-escpos", { chooseDevice: true }), true);
    pending.resolve({ status: "ok", bytesWritten: 1 });
    await setImmediate();
    assert.equal(usbDevice.writes, 1);
    assert.equal(cable.getP83UsbPrinterSnapshot().status, "connected");
    await cable.disconnectP83UsbPrinter();
  });

  await t.test("поздний ответ BLE после таймаута не забирает ручное подключение", async t => {
    setReceiptExportSettings({ printer: "system", transport: "bluetooth" });
    const old = blePrinter("late"), next = blePrinter("manual");
    const waiting = Promise.withResolvers();
    old.gatt.connect = async function () {
      await waiting.promise;
      this.connected = true;
      return this;
    };
    let expire;
    t.mock.method(globalThis, "setTimeout", fn => { expire = fn; });
    bluetooth.requestDevice = async () => old;
    const opening = ble.connectBluetoothPrinter("system", { chooseDevice: true });
    await setImmediate();
    expire();
    assert.equal(await opening, false);
    assert.equal(ble.getBluetoothPrinterSnapshot().status, "disconnected");
    bluetooth.requestDevice = async () => next;
    assert.equal(await ble.connectBluetoothPrinter("system", { chooseDevice: true }), true);
    waiting.resolve();
    await setImmediate();
    assert.equal(old.gatt.connected, false);
    assert.equal(next.gatt.connected, true);
    assert.equal(ble.getBluetoothPrinterSnapshot().deviceId, "manual");
    assert.equal(old.writes + next.writes, 0);
    ble.disconnectBluetoothPrinter();
  });
});
