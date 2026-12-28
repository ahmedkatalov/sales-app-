import test from "node:test";
import assert from "node:assert/strict";
import { p83Model, paperDefaults } from "../src/utils/printerModel.js";

test("распознавание версии P83 и ширины чековой ленты по названию", () => {
  assert.equal(p83Model("XLife_P83CD"), "P83CD");
  assert.equal(p83Model("XP-P83 D"), "P83-D");
  assert.equal(p83Model("P830"), undefined);
  assert.equal(p83Model("Xprinter P83CC (203 DPI)"), "P83CC");
  const saved = { format: "58", paperWidth: 58 };
  assert.deepEqual(paperDefaults(saved, "p83", "P83"), { format: "a4" });
  for (const name of ["POS-80", "Xprinter 80C", "MTP_80", "Чековый 80 мм"]) {
    assert.equal(paperDefaults(saved, "system", name).paperWidth, 80);
  }
  assert.equal(paperDefaults(saved, "system", "XP-8037").paperWidth, 58);
  assert.equal(paperDefaults({ paperWidth: 80 }, "usb-escpos", "BT-58mm").paperWidth, 58);
});

test("выбор принтера сохраняет конкретный режим только после удачного подключения", async t => {
  const values = new Map();
  const calls = [];
  let respond;
  const bridge = {
    postMessage(text) {
      const msg = JSON.parse(text);
      calls.push(msg);
      const send = answer => bridge.onmessage({ data: JSON.stringify({ ...answer, id: msg.id }) });
      if (msg.action === "disconnect") queueMicrotask(() => send({ ok: true, connected: false }));
      else respond = send;
    },
  };
  const point = id => values.set("sales_app_workspace", JSON.stringify({ dataAccountId: id }));
  point(10);
  for (const [key, value] of Object.entries({
    window: Object.assign(new EventTarget(), { OkvionNative: bridge }),
    document: Object.assign(new EventTarget(), { hidden: false }),
    localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  const { getReceiptExportSettings: read, setReceiptExportSettings: save } = await import("../src/utils/receiptExport.js");
  const { connectLocalPrinter, isPrinterBusy, localTransport } = await import("../src/utils/receiptPrintJob.js");
  const pick = detect => connectLocalPrinter(read(), { detect });
  const usb = { ok: true, connected: true, name: "Xprinter P83", deviceId: "usb1", model: "p83" };
  const bt = { ok: true, connected: true, name: "POS-80", deviceId: "bt1", model: "system" };
  const initial = read();
  const select = pick("usb");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "auto");
  assert.equal(isPrinterBusy(), true);
  assert.equal(read(), initial);
  await assert.rejects(pick("bluetooth"), /занят/);
  respond(usb);
  await select;
  assert.equal(isPrinterBusy(), false);
  assert.equal(read().printer, "p83");
  assert.equal(read().deviceName, usb.name);
  assert.equal(read().transport, "usb");
  assert.equal(read().deviceId, usb.deviceId);
  save({ ...read(), autoPrint: true, stationId: "station", format: "53" });
  const same = pick("usb");
  respond(usb);
  assert.equal((await same).automationCleared, false);
  const oldSettings = read();
  assert.equal(oldSettings.format, "53");
  assert.equal(oldSettings.autoPrint, true);
  assert.equal(oldSettings.stationId, "station");
  const cancel = pick("bluetooth");
  respond({ ok: false, connected: false, cancelled: true });
  assert.equal(await cancel, null);
  const failed = pick("bluetooth");
  respond({ ok: false, connected: false, error: "Нет доступа" });
  await assert.rejects(failed, /Нет доступа/);
  assert.equal(read(), oldSettings);
  assert.equal(localTransport(oldSettings).snapshot().status, "connected");
  const changed = pick("bluetooth");
  respond(bt);
  assert.equal((await changed).automationCleared, true);
  assert.equal(read().autoPrint, false);
  assert.equal(read().stationId, "");
  assert.equal(read().printer, "system");
  assert.equal(read().paperWidth, 80);
  assert.equal(read().transport, "bluetooth");
  assert.equal(localTransport(read()).snapshot().status, "connected");
  assert.equal(localTransport(oldSettings).snapshot().status, "disconnected");
  save({ ...read(), paperWidth: 58, autoPrint: true, cutPaper: true });
  const reconnect = pick("bluetooth");
  respond(bt);
  await reconnect;
  assert.equal(read().paperWidth, 58);
  assert.equal(read().autoPrint, true);
  const replacement = pick("bluetooth");
  respond({ ...bt, deviceId: "bt2" });
  assert.equal((await replacement).automationCleared, true);
  assert.equal(read().cutPaper, false);
  assert.equal(read().autoPrint, false);
  const switched = pick("usb");
  point(20);
  respond(usb);
  await assert.rejects(switched, /Настройки кассы изменились/);
  assert.equal(read().printer, "browser");
  assert.equal(localTransport(oldSettings).snapshot().status, "disconnected");
  point(10);
  assert.equal(read().deviceId, "bt2");
  assert.equal(isPrinterBusy(), false);
  assert.ok(calls.every(request => request.action !== "print"));
});
