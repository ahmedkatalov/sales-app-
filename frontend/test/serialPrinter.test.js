import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

function makePort(info = { usbVendorId: 123, usbProductId: 321 }) {
  return {
    getInfo: () => info, connected: true, opens: [], writes: [], writable: null,
    async open(options) {
      this.opens.push(options);
      this.writable = new WritableStream({
        write: async chunk => {
          this.writes.push(...chunk);
          if (this.fail) throw new Error("Cable detached");
        },
      });
    },
    async close() {
      assert.ok(!this.writable?.locked);
      this.writable = null;
    },
  };
}

test("COM-принтер выбирается вручную, после этого только однозначное восстановление без повтора данных", async t => {
  const events = {};
  let selected = makePort();
  let ports = [selected];
  let prompts = 0;
  let getPorts = async () => ports;
  const serial = {
    requestPort: async () => { prompts++; return selected; },
    getPorts: () => getPorts(),
    addEventListener(name, fn) { events[name] = fn; },
  };
  const values = new Map();
  const localStorage = {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
    get length() { return values.size; }, key: i => [...values.keys()][i],
  };
  for (const [key, value] of Object.entries({ navigator: { serial }, localStorage })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  const { setReceiptExportSettings } = await import("../src/utils/receiptExport.js");
  setReceiptExportSettings({ printer: "serial", baudRate: 19200 });
  const {
    connectSerialPrinter: connect, disconnectSerialPrinter: disconnect, restoreSerialPrinter: restore,
    setSerialAutoReconnect: enable, sendSerialPrinterData: send, getSerialPrinterSnapshot: snapshot,
  } = await import("../src/utils/serialPrinter.js");
  enable(true);
  assert.equal(await restore(), false);
  assert.equal(selected.opens.length, 0);
  assert.equal(prompts, 0);
  assert.equal(await connect(), true);
  assert.deepEqual(selected.opens, [{ baudRate: 19200 }]);
  assert.equal(prompts, 1);
  const originalId = snapshot().deviceId;
  assert.ok(originalId);
  const payload = new Uint8Array(8200).fill(42);
  const writing = send(payload);
  await assert.rejects(send(payload), /ещё передаётся/);
  await writing;
  assert.deepEqual(selected.writes, [...payload]);
  assert.ok(!selected.writable.locked);
  events.disconnect({ target: selected });
  assert.equal(snapshot().status, "disconnected");
  assert.equal(await restore(), false);
  events.connect({ target: selected });
  assert.equal(await restore(), true);
  assert.equal(prompts, 1);
  assert.equal(snapshot().deviceId, originalId);
  assert.deepEqual(selected.writes, [...payload]);

  selected.fail = true;
  await assert.rejects(send(Uint8Array.of(12)), /Проверьте ленту/);
  assert.equal(snapshot().printing, false);
  assert.equal(snapshot().status, "disconnected");
  await restore();
  assert.equal(selected.writes.length, payload.length + 1);
  await disconnect({ pauseReconnect: true });
  assert.equal(await restore(), false);
  events.connect({ target: selected });
  await setImmediate();
  assert.equal(snapshot().status, "disconnected");

  const other = makePort();
  ports = [selected, other];
  await connect();
  await disconnect();
  assert.equal(await restore(), false);
  assert.match(snapshot().error, /Несколько/);
  ports = [other];
  assert.equal(await restore(), false);
  assert.equal(other.opens.length, 0);
  assert.equal(prompts, 2);

  selected = makePort({ bluetoothServiceClassId: "00001101-0000-1000-8000-00805f9b34fb" });
  ports = [other, selected];
  assert.equal(await connect(), true);
  assert.notEqual(snapshot().deviceId, originalId);
  assert.match(snapshot().deviceName, /Bluetooth Classic/);
  await disconnect();
  assert.equal(await restore(), true);
  assert.equal(other.opens.length, 0);
  selected.connected = false;
  assert.equal(await restore(), false);
  assert.equal(snapshot().status, "disconnected");
  selected.connected = true;

  let unblock;
  getPorts = () => new Promise(resolve => { unblock = resolve; });
  const stale = restore();
  await disconnect({ pauseReconnect: true });
  unblock(ports);
  assert.equal(await stale, false);
  assert.equal(snapshot().status, "disconnected");
  assert.equal(prompts, 3);

  selected = makePort({});
  ports = [selected];
  getPorts = async () => ports;
  assert.equal(await connect(), true);
  await disconnect();
  assert.equal(await restore(), false);
  assert.equal(prompts, 4);

  // A serial write may never settle. The caller must be released, and a
  // recovered connection must not transmit the rest of that receipt.
  selected = makePort();
  ports = [selected];
  assert.equal(await connect(), true);
  let blockedWrites = 0;
  selected.writable = new WritableStream({
    write() { blockedWrites++; return new Promise(() => {}); },
  });
  const normalTimer = globalThis.setTimeout;
  try {
    globalThis.setTimeout = (fn, ms) => normalTimer(fn, ms === 15_000 ? 5 : ms);
    await assert.rejects(send(payload), /Проверьте ленту/);
  } finally {
    globalThis.setTimeout = normalTimer;
  }
  assert.equal(blockedWrites, 1);
  assert.equal(snapshot().printing, false);
  assert.equal(await restore(), true);
  assert.deepEqual(selected.writes, []);

  await disconnect();
  getPorts = () => new Promise(resolve => { unblock = resolve; });
  const slow = restore();
  const previous = selected;
  selected = makePort({ usbVendorId: 123, usbProductId: 456 });
  assert.equal(await connect({ chooseDevice: true }), true);
  const newId = snapshot().deviceId;
  unblock([previous]);
  assert.equal(await slow, false);
  assert.equal(snapshot().deviceId, newId);
  assert.equal(snapshot().status, "connected");

  await t.test("COM-порт привязан к своей точке, даже когда адаптеры одинаковы", async () => {
    const point = id => values.set("sales_app_workspace", JSON.stringify({ dataAccountId: id }));
    const bind = () => setReceiptExportSettings({ printer: "serial", deviceId: snapshot().deviceId });
    const a = makePort(), b = makePort();
    getPorts = async () => ports;
    ports = [a, b];
    point(42);
    setReceiptExportSettings({ printer: "serial" });
    assert.equal(await restore(), false);
    selected = a;
    assert.ok(await connect());
    bind();
    const first = snapshot().deviceId;
    point(43);
    setReceiptExportSettings({ printer: "serial" });
    await assert.rejects(send(Uint8Array.of(42)), /подключите/);
    assert.equal(await restore(), false);
    assert.equal(a.writable, null);
    assert.equal(await connect(), false, "невозможно привязать тот же порт к другой точке");
    assert.match(snapshot().error, /другой точке/);
    selected = b;
    assert.ok(await connect());
    bind();
    const second = snapshot().deviceId;
    assert.notEqual(first, second);
    const before = prompts;
    point(42);
    assert.ok(await restore());
    assert.equal(snapshot().deviceId, first);
    await send(Uint8Array.of(1));
    await disconnect({ pauseReconnect: true });
    point(43);
    assert.ok(await restore());
    assert.equal(snapshot().deviceId, second);
    await send(Uint8Array.of(2));
    point(42);
    assert.equal(await restore(), false);
    assert.deepEqual(a.writes, [1]);
    assert.deepEqual(b.writes, [2]);
    point(43);
    ports = [makePort()];
    assert.equal(await restore(), false, "новый порт без аппаратного ID нельзя отличить от другой точки");
    assert.equal(ports[0].opens.length, 0);
    ports = [a, b];
    assert.ok(await restore());
    assert.equal(snapshot().deviceId, second);
    assert.equal(prompts, before);
  });
  enable(false);
});
