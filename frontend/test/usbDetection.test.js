import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

function usbDevice(productName, descriptor = "") {
  const alternate = {
    alternateSetting: 0, interfaceClass: 7,
    endpoints: [{ type: "bulk", direction: "out", endpointNumber: 2 }],
  };
  const configuration = { configurationValue: 1, interfaces: [{ interfaceNumber: 0, alternate, alternates: [alternate] }] };
  return {
    vendorId: 123, productId: 456, productName, serialNumber: "test-" + productName,
    configuration, configurations: [configuration], opened: false, writes: 0,
    async open() { this.opened = true; },
    async close() { this.opened = false; },
    async claimInterface() {},
    async controlTransferIn() {
      if (!descriptor) throw new DOMException("Unsupported", "NetworkError");
      const bytes = new TextEncoder().encode("\0\0" + descriptor);
      const data = new DataView(bytes.buffer);
      data.setUint16(0, data.byteLength);
      return { status: "ok", data };
    },
    async transferOut() { this.writes++; throw new Error("При определении модели нельзя печатать"); },
  };
}

test("автовыбор USB-профиля без отправки чека", async t => {
  const values = new Map();
  let selected, prompts = 0;
  const usb = Object.assign(new EventTarget(), {
    async requestDevice({ filters }) {
      prompts++;
      assert.ok(filters.some(filter => filter.classCode === 7));
      if (!selected) throw new DOMException("Cancelled", "NotFoundError");
      return selected;
    },
    async getDevices() { return selected ? [selected] : []; },
  });
  for (const [key, value] of Object.entries({
    navigator: { usb },
    localStorage: { getItem: key => values.get(key), setItem: (key, val) => values.set(key, val) },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  const cable = await import("../src/utils/p83UsbPrinter.js");
  const { setReceiptExportSettings } = await import("../src/utils/receiptExport.js");
  const state = cable.getP83UsbPrinterSnapshot;
  const first = usbDevice("USB Composite Device", "MFG:Xprinter;MDL:P83CC;CMD:ESC/POS;");
  const auto = device => {
    selected = device;
    const before = prompts;
    const result = cable.connectAutoUsbPrinter();
    assert.equal(prompts, before + 1, "выбор вызывается синхронно и ровно один раз");
    return result;
  };

  await t.test("отмена без подключённого устройства", async () => {
    assert.equal(await auto(null), false);
    assert.equal(state().status, "disconnected");
    assert.equal(state().error, "");
    assert.equal(values.size, 0);
  });

  await t.test("P83CC по IEEE 1284 на составном устройстве, сохранение и восстановление", async () => {
    assert.equal(await auto(first), true);
    assert.equal(state().model, "p83");
    assert.equal(state().deviceName, "P83CC");
    const id = state().deviceId;
    assert.ok(id);
    assert.equal(JSON.parse(values.get("okvion.p83UsbDevice")).deviceId, id);
    assert.equal(values.has("okvion_receipt_export"), false);
    assert.equal(first.writes, 0);
    setReceiptExportSettings({ printer: "p83", transport: "usb" });
    await cable.disconnectP83UsbPrinter();
    const before = prompts;
    cable.setP83UsbAutoReconnect(true);
    await setImmediate();
    assert.equal(state().status, "connected");
    assert.equal(state().model, "p83");
    assert.equal(state().deviceId, id);
    assert.equal(state().deviceName, "P83CC");
    assert.equal(prompts, before);
    assert.equal(first.writes, 0);
  });

  await t.test("отмена, неизвестный протокол, офисный принтер и занятый порт сохраняют прежний выбор", async () => {
    const id = state().deviceId;
    const locked = usbDevice("POS-58");
    locked.claimInterface = async () => { throw new Error("Busy"); };
    for (const [device, message] of [
      [null, /^$/],
      [usbDevice("Unknown USB"), /Unknown USB.*Другие способы/],
      [usbDevice("HP LaserJet", "MODEL:HP LaserJet;COMMAND SET:PCL6,POSTSCRIPT;"), /системную печать/],
      [usbDevice("Thermal Receipt Label Printer", "CMD:ZPL;"), /системную печать/],
      [locked, /интерфейс принтера недоступен/],
    ]) {
      assert.equal(await auto(device), false);
      assert.match(state().error, message);
      assert.equal(state().status, "connected");
      assert.equal(state().model, "p83");
      assert.equal(state().deviceId, id);
      assert.equal(first.opened, true);
      assert.ok(!device?.opened && !device?.writes);
    }
    assert.equal(values.has("okvion.escPosUsbDevice"), false);
  });

  await t.test("ESC/POS по набору команд и имени, идентификатор сохраняется после восстановления", async () => {
    const second = usbDevice("USB Printer", "MODEL:Store 80;COMMAND SET:ESC/POS;");
    assert.equal(await auto(second), true);
    assert.equal(first.opened, false);
    assert.equal(state().deviceName, "Store 80");
    assert.equal(state().model, "usb-escpos");
    assert.equal(state().error, "");
    const id = state().deviceId;
    assert.equal(JSON.parse(values.get("okvion.escPosUsbDevice")).deviceId, id);
    setReceiptExportSettings({ printer: "usb-escpos", transport: "usb" });
    await cable.disconnectP83UsbPrinter();
    assert.equal(await cable.restoreP83UsbPrinter(), true);
    assert.equal(state().deviceId, id);
    assert.equal(second.writes, 0);
    for (const name of ["XP-58IIH", "POS-80", "EPSON TM-T20III", "USB Receipt Printer", "Xprinter P83-D"]) {
      const device = usbDevice(name);
      assert.equal(await auto(device), true);
      assert.equal(state().model, name.includes("P83") ? "p83" : "usb-escpos");
      assert.equal(state().deviceName, name);
      assert.equal(device.writes, 0);
    }
    await cable.disconnectP83UsbPrinter();
  });

  await t.test("неизвестный чековый принтер можно подключить вручную", async () => {
    const device = usbDevice("Generic 001");
    assert.equal(await auto(device), false);
    assert.equal(await cable.connectP83UsbPrinter("usb-escpos", { chooseDevice: true }), true);
    assert.equal(state().deviceName, "Generic 001");
    assert.equal(state().model, "usb-escpos");
    assert.equal(device.writes, 0);
    await cable.disconnectP83UsbPrinter();
  });
});
