import test from "node:test";
import assert from "node:assert/strict";
import { epsonHost, epsonImage, epsonStatus } from "../src/utils/epsonPrint.js";
import { getReceiptExportSettings, isAppleMobile, setReceiptExportSettings } from "../src/utils/receiptExport.js";
import { isPrinterBusy, printPaidReceipt, samePrinter, shouldAutoPrint } from "../src/utils/receiptPrintJob.js";
import { pollStation, printAtStation, releaseStation, stationHeartbeat, stationOnline } from "../src/utils/receiptStation.js";

function environment(t, respond) {
  const values = new Map();
  const storage = { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) };
  const fetch = async (url, options) => {
    const body = options.body && JSON.parse(options.body);
    const result = respond(url.split("?")[0], body);
    return new Response(JSON.stringify(result));
  };
  for (const [key, value] of Object.entries({ window: { setTimeout, clearTimeout }, localStorage: storage, fetch })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key));
  }
  return point => storage.setItem("sales_app_workspace", JSON.stringify({ dataAccountId: point }));
}

test("iPadOS с настольным Safari, старый профиль и переход между точками", t => {
  assert.ok(isAppleMobile({ userAgent: "Mozilla/5.0 (iPad; CPU OS 16_1)" }));
  assert.ok(isAppleMobile({ platform: "MacIntel", maxTouchPoints: 5 }));
  assert.equal(isAppleMobile({ platform: "MacIntel", maxTouchPoints: 0 }), false);
  const point = environment(t);
  localStorage.setItem("okvion_receipt_export", JSON.stringify({ printer: "p83", transport: "usb" }));
  point(12);
  assert.equal(getReceiptExportSettings().printer, "browser");
  setReceiptExportSettings({ printer: "station", autoPrint: true, paperWidth: 80 });
  point(13);
  assert.equal(getReceiptExportSettings().autoPrint, false);
  assert.equal(getReceiptExportSettings().paperWidth, 58);
  point(12);
  assert.equal(getReceiptExportSettings().autoPrint, true);
  assert.equal(getReceiptExportSettings().paperWidth, 80);
});

test("автопечать доступна только при новом подтверждении покупки и совпадении устройства", () => {
  const paid = { saleId: 7, delivery: "print" };
  const settings = { autoPrint: true, printer: "usb-escpos", deviceId: "A" };
  assert.ok(shouldAutoPrint(settings, paid));
  assert.ok(!shouldAutoPrint({ autoPrint: false }, paid));
  assert.ok(!shouldAutoPrint(settings, { ...paid, manualOnly: true }));
  for (const delivery of ["sent", "failed", "pending", "blocked"]) {
    assert.ok(!shouldAutoPrint(settings, { ...paid, delivery }));
  }
  const active = { status: "connected", model: "usb-escpos", deviceId: "A" };
  assert.ok(samePrinter(settings, active));
  assert.ok(!samePrinter(settings, { ...active, deviceId: "B" }));
  assert.ok(!samePrinter(settings, { ...active, status: "connecting" }));
});

test("повторная отрисовка оплаты и потерянный ответ не создают новую команду печати", async t => {
  const calls = [];
  environment(t, (path, body) => {
    calls.push({ path, body });
    if (calls.length === 1) throw new TypeError("lost reply");
    return { id: 33, status: "sent" };
  })(23);
  setReceiptExportSettings({ printer: "station", autoPrint: true });
  const settings = getReceiptExportSettings();
  const receipt = { saleId: 8, delivery: "print" };
  const first = printPaidReceipt(settings, receipt);
  assert.equal(printPaidReceipt(settings, receipt), first);
  await first;
  assert.equal(isPrinterBusy(), false);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0].body.requestId, "auto-8");
  assert.equal(calls[0].body.accountId, 23);
  assert.equal(calls[0].path, "/api/receipts/station/jobs");
  await printAtStation({ saleId: 8 });
  assert.notEqual(calls[2].body.requestId, "auto-8");
});

test("после обрыва станция сообщает о неопределённом исходе, при потере ответа повторяет только подтверждение", async t => {
  let sends = 0;
  const finish = [];
  environment(t, (path, body) => {
    if (path.endsWith("/poll")) return { online: true, job: { id: 5, test: true, saleId: 0 } };
    finish.push(body);
    if (finish.length === 1) throw new TypeError("lost acknowledgment");
    return { status: body.status };
  })(24);
  await assert.rejects(pollStation("id", () => true, async () => { sends++; throw new Error("USB"); }), /USB/);
  assert.equal(sends, 1);
  assert.equal(finish.length, 2);
  assert.equal(finish[0].status, "unknown");
  assert.deepEqual(finish[0], finish[1]);
  await pollStation("id", () => false, () => { sends++; });
  assert.equal(sends, 1);
  assert.equal(finish.at(-1).status, "failed");
  await pollStation("id", () => true, async () => ({ idleConfirmed: false }));
  assert.equal(finish.at(-1).status, "unknown");
  await pollStation("id", () => true, async () => ({ idleConfirmed: true }));
  assert.equal(finish.at(-1).status, "sent");
});

test("во время долгой печати станция лишь продлевает соединение", async t => {
  let heartbeat;
  environment(t, (_, body) => { heartbeat = body; return { online: true }; })(25);
  await stationHeartbeat("desk");
  assert.deepEqual(heartbeat, { stationId: "desk", ready: true, heartbeatOnly: true, accountId: 25 });
});

test("касса видит имя принтера станции выбранной точки", async t => {
  let poll;
  environment(t, (path, body) => {
    if (path.endsWith("/poll")) poll = body;
    return { online: true, printerName: "Бар · P83" };
  })(26);
  await pollStation("id", () => true, () => {}, "Бар · P83");
  assert.deepEqual(poll, { stationId: "id", ready: true, printerName: "Бар · P83", accountId: 26 });
  assert.equal(await stationOnline(), "Бар · P83");
  await releaseStation("old", 25);
  assert.deepEqual(poll, { stationId: "old", ready: false, accountId: 25 });
});

test("ePOS отправляет чёрные пиксели старшим битом вперёд и расшифровывает ошибки принтера", () => {
  const data = new Uint8Array(32).fill(255);
  data[0] = data[28] = 0;
  const canvas = { width: 8, height: 1, getContext: () => ({ getImageData: () => ({ data }) }) };
  assert.equal(epsonImage(canvas), '<image width="8" height="1" mode="mono">gQ==</image><cut type="feed"/>');
  assert.equal(epsonStatus("true", "", 2), "");
  assert.match(epsonStatus("1", "", 0x20000), /Скоро/);
  assert.throws(() => epsonStatus("false", "", 0x80008), /бумага/);
  assert.throws(() => epsonStatus("false", "EPTR_COVER_OPEN", 0), /крышку/);
  assert.throws(() => epsonStatus("true", "", 8), /не в сети/);
});

test("адрес ePOS ограничен указанным локальным устройством", () => {
  assert.equal(epsonHost("https://POS.local/"), "pos.local");
  assert.equal(epsonHost("192.168.10.28"), "192.168.10.28");
  for (const host of ["", "http://pos.local", "pos.local/print", "pos.local@other.local", "example.com", "127.0.0.1", "172.32.0.1", "10.0.00.3", "192.168.1.256"]) {
    assert.throws(() => epsonHost(host));
  }
});
