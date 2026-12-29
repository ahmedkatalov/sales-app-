import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

function p83(id) {
  const notifications = Object.assign(new EventTarget(), { async startNotifications() {} });
  const device = Object.assign(new EventTarget(), { name: "P83", id, opens: 0, feeds: 0, writes: 0 });
  const channel = {
    properties: { write: true },
    async writeValueWithResponse(data) {
      device.writes++;
      if (data[1] === 0 && data[5] === 3) device.feeds++;
      if (data[1] !== 0x10) return;
      for (let i = 0; i < data.length; i += 10) {
        notifications.value = new DataView(Uint8Array.of(0x64, 0xff, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0x9b).buffer);
        notifications.dispatchEvent(new Event("characteristicvaluechanged"));
      }
    },
  };
  device.gatt = {
    connected: false,
    async connect() { device.opens++; this.connected = true; return this; },
    disconnect() { this.connected = false; device.dispatchEvent(new Event("gattserverdisconnected")); },
    async getPrimaryService() {
      return { async getCharacteristic(uuid) {
        if (uuid.includes("ff03")) return null;
        return uuid.includes("ff01") ? notifications : channel;
      } };
    },
  };
  return device;
}

test("касса привязывает два одноимённых P83 к разным точкам", async t => {
  const first = p83("p83-A"), second = p83("p83-B");
  let choice = first, prompts = 0;
  const bluetooth = Object.assign(new EventTarget(), {
    async requestDevice() { prompts++; return choice; },
    async getDevices() { return [second, first]; },
  });
  const records = new Map([
    ["okvion.bluetoothPrinters", JSON.stringify({ p83: { id: first.id } })],
    ["okvion_receipt_export", JSON.stringify({ printer: "p83", deviceId: first.id, autoPrint: true })],
  ]);
  const storage = {
    get length() { return records.size; }, key: i => Array.from(records.keys())[i],
    getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, value),
    removeItem: key => records.delete(key),
  };
  const printed = [];
  const ctx = {
    fillRect() {}, drawImage() {}, fillText(text) { printed.push(text); },
    measureText(text) { return { width: text.length * 8 }; },
    getImageData(x, y, w, h) { return { data: new Uint8ClampedArray(w * h * 4).fill(255) }; },
  };
  const document = Object.assign(new EventTarget(), { createElement: () => ({ getContext: () => ctx }) });
  for (const [name, value] of Object.entries({ window: new EventTarget(), navigator: { bluetooth }, document, localStorage: storage })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name));
  }
  const { setCurrentWorkspace } = await import("../src/api.js");
  const point = id => setCurrentWorkspace({ dataAccountId: id, name: id === 10 ? "Север" : "Юг" });
  point(10);
  const { getReceiptExportSettings: read, setReceiptExportSettings: save } = await import("../src/utils/receiptExport.js");
  const { connectLocalPrinter, printReceiptJob, releasePointPrinter, localTransport, unbindPointPrinter } = await import("../src/utils/receiptPrintJob.js");
  const { getBluetoothPrinterSnapshot: status, setBluetoothPrinterAutoReconnect, restoreBluetoothPrinter: restore,
    disconnectBluetoothPrinter: disconnect } = await import("../src/utils/bluetoothPrinter.js");
  const pick = () => connectLocalPrinter(read(), { detect: "bluetooth" });
  setBluetoothPrinterAutoReconnect(true);
  assert.equal(await restore(), false, "не присваиваем точке последний общий принтер");
  await pick();
  save({ ...read(), printerAlias: "Бар", autoPrint: true });
  const north = read();
  await releasePointPrinter(localTransport(north));
  point(20);
  assert.equal(read().deviceId, "");
  await assert.rejects(pick(), /уже привязан/);
  assert.equal(first.opens, 1, "отказ до открытия соединения");
  choice = second;
  await pick();
  save({ ...read(), printerAlias: "Зал" });
  assert.equal(read().deviceId, second.id);
  await assert.rejects(printReceiptJob(north, { test: true }), /изменились/);
  await assert.rejects(printReceiptJob(read(), { receipt: { saleId: 7, pointId: 10 } }), /другой точке/);
  assert.equal(first.writes + second.writes, 0);
  await printReceiptJob(read(), { test: true, incoming: true, appearance: {
    shopName: "Avelór", shopFont: "serif", shopSize: "large", showBrand: false,
  } });
  assert.equal(printed[0], "Avelór");
  assert.ok(printed.includes("Точка · Юг"));
  assert.ok(!printed.includes("Okvion Sales"));
  assert.equal(second.feeds, 1);
  const numberOfPrompts = prompts;

  point(10);
  assert.equal(read().printerAlias, "Бар");
  assert.ok(read().autoPrint);
  // Even before the UI cleanup, the live link to the other point must not be used.
  await assert.rejects(printReceiptJob(read(), { test: true, incoming: true }), /не совпадает/);
  const job = printReceiptJob(read(), { test: true });
  await setImmediate();
  assert.equal(status().deviceId, first.id);
  assert.equal(second.gatt.connected, false);
  const source = localTransport(read());
  point(20);
  const release = releasePointPrinter(source);
  await Promise.all([job, release]);
  assert.equal(first.feeds, 1);
  assert.equal(second.feeds, 1);
  assert.ok(printed.includes("Север"));
  assert.equal(printed.at(-1), "Okvion Sales");
  assert.equal(read().printerAlias, "Зал");
  assert.equal(await restore(), true);
  assert.equal(status().deviceId, second.id);
  disconnect({ pauseReconnect: true });
  point(10);
  assert.equal(await restore(), true);
  assert.equal(status().deviceId, first.id);
  disconnect();
  point(20);
  assert.equal(await restore(), false, "отключение действует только в выбранной точке");
  await connectLocalPrinter(read());
  assert.equal(prompts, numberOfPrompts);
  assert.equal(read().printerAlias, "Зал");

  // A late enumeration must not take over a new connection.
  disconnect();
  const delayed = Promise.withResolvers();
  bluetooth.getDevices = () => delayed.promise;
  const oldRestore = restore();
  point(10);
  disconnect();
  bluetooth.getDevices = async () => [second];
  assert.equal(await restore(), false, "нет подходящего P83");
  await assert.rejects(printReceiptJob(read(), { test: true }), /Проверьте подключение/);
  assert.equal(prompts, numberOfPrompts);
  bluetooth.getDevices = async () => [second, first];
  assert.equal(await restore(), true);
  delayed.resolve([second]);
  assert.equal(await oldRestore, false);
  assert.equal(status().deviceId, first.id);
  assert.equal(second.feeds, 1);
  await unbindPointPrinter(read());
  assert.equal(read().printer, "browser");
  assert.equal(read().printerAlias, "");
  assert.equal(read().autoPrint, false);
  assert.equal(first.gatt.connected, false);
  point(20);
  save({ ...north, printerAlias: "устарело" });
  assert.equal(read().printerAlias, "Зал");
  choice = first;
  await pick();
  assert.equal(read().deviceId, first.id);
  assert.equal(read().printerAlias, "");
  disconnect();
});
