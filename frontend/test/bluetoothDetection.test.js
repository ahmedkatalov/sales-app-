import test from "node:test";
import assert from "node:assert/strict";

const uuid = value => "0000" + value + "-0000-1000-8000-00805f9b34fb";
const missing = () => { throw new DOMException("Missing channel", "NotFoundError"); };

function peripheral(name, profile, { writable = true, status = true } = {}) {
  const xlife = profile === "p83";
  const device = Object.assign(new EventTarget(), { id: name, name, writes: 0, opens: 0 });
  device.gatt = {
    connected: false,
    async connect() { this.connected = true; device.opens++; return this; },
    disconnect() { this.connected = false; device.dispatchEvent(new Event("gattserverdisconnected")); },
    async getPrimaryService(id) {
      if (id !== uuid(xlife ? "ff00" : "18f0")) missing();
      return {
        async getCharacteristic(id) {
          if (id === uuid(xlife ? "ff02" : "2af1")) return {
            properties: { write: writable },
            async writeValueWithResponse() { device.writes++; },
          };
          if (id === uuid("ff01") && status && xlife) return {
            properties: { notify: true },
            async startNotifications() { device.listening = true; },
          };
          missing();
        },
      };
    },
  };
  return device;
}

test("при подключении BLE Okvion выбирает проверенный профиль без пробных записей", async t => {
  const saved = new Map(), prompts = [];
  let choice;
  const bluetooth = Object.assign(new EventTarget(), {
    async requestDevice(options) {
      prompts.push(options);
      if (!choice) throw new DOMException("Cancelled", "NotFoundError");
      return choice;
    },
    async getDevices() { return [choice]; },
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => original ? Object.defineProperty(globalThis, "navigator", original) : Reflect.deleteProperty(globalThis, "navigator"));
  Object.defineProperty(globalThis, "navigator", { value: { bluetooth }, configurable: true });
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => storage ? Object.defineProperty(globalThis, "localStorage", storage) : Reflect.deleteProperty(globalThis, "localStorage"));
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
  });
  const ble = await import("../src/utils/bluetoothPrinter.js");
  const { setReceiptExportSettings } = await import("../src/utils/receiptExport.js");
  const select = ble.connectAutoBluetoothPrinter;
  const snapshot = ble.getBluetoothPrinterSnapshot;
  const remembered = () => JSON.parse(saved.get("okvion.bluetoothPrinters"));
  const first = peripheral("POS-58", "system");
  choice = first;
  const opening = select();
  assert.equal(prompts.length, 1, "окно открывается сразу в обработчике нажатия");
  assert.deepEqual(new Set(prompts[0].optionalServices), new Set([uuid("18f0"), uuid("ff00")]));
  assert.equal(prompts[0].acceptAllDevices, undefined);
  assert.equal(await opening, true);
  assert.equal(prompts.length, 1);
  assert.equal(snapshot().model, "system");
  assert.equal(remembered().system.id, first.id);

  choice = null;
  assert.equal(await select(), false);
  assert.equal(snapshot().error, "");
  assert.equal(snapshot().deviceId, first.id);
  for (const other of [
    peripheral("Printer", "system", { writable: false }),
    peripheral("Sensor", "p83"),
    peripheral("XP-P83", "p83", { status: false }),
    peripheral("P83CC", "p83"),
  ]) {
    choice = other;
    assert.equal(await select(), false, other.name);
    assert.ok(snapshot().error);
    assert.equal(snapshot().status, "connected");
    assert.equal(snapshot().deviceId, first.id);
    assert.equal(first.gatt.connected, true);
    assert.equal(other.gatt.connected, false);
    assert.equal(other.writes, 0);
    assert.equal(remembered().p83, undefined);
  }

  choice = peripheral("Xprinter P83CD", "p83");
  assert.equal(await select(), true);
  assert.equal(snapshot().model, "p83");
  assert.equal(snapshot().deviceId, choice.id);
  assert.equal(snapshot().error, "");
  assert.equal(first.gatt.connected, false);
  assert.equal(choice.listening, true);
  assert.equal(remembered().p83.id, choice.id);
  assert.equal(remembered().auto, undefined);
  assert.equal(await select(), true);
  assert.equal(choice.opens, 1, "повторный выбор того же принтера сохраняет соединение");

  setReceiptExportSettings({ printer: "p83", transport: "bluetooth" });
  ble.disconnectBluetoothPrinter();
  const requests = prompts.length;
  ble.setBluetoothPrinterAutoReconnect(true);
  assert.equal(await ble.restoreBluetoothPrinter(), true);
  assert.equal(snapshot().model, "p83");
  assert.equal(choice.opens, 2);
  assert.equal(prompts.length, requests);
  assert.equal(choice.writes + first.writes, 0);
  ble.disconnectBluetoothPrinter({ pauseReconnect: true });
  assert.equal(await ble.restoreBluetoothPrinter(), false);
});
