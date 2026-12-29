import test from "node:test";
import assert from "node:assert/strict";

test("Android восстанавливает USB, печатает одним заданием и использует Classic вместо BLE", async t => {
  const saved = new Map([
    ["okvion_receipt_export", JSON.stringify({ printer: "p83", transport: "usb" })],
  ]);
  const requests = [];
  let answer = { ok: true, connected: true, name: "P83", deviceId: "usb-1" };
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
    localStorage: {
      get length() { return saved.size; }, key: i => [...saved.keys()][i],
      getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value),
    },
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
  assert.equal(usb.getP83UsbPrinterSnapshot().deviceId, "usb-1");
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
  assert.equal(requests[1].deviceId, "usb-1");
  answer = { ok: true, connected: false };
  await usb.disconnectP83UsbPrinter({ pauseReconnect: true });
  assert.equal(await usb.restoreP83UsbPrinter(), false);
  assert.equal(requests.at(-1).action, "disconnect");
  assert.equal(requests.at(-1).forget, true);
  const hardware = transport => fakeWindow.dispatchEvent(Object.assign(new Event("message"), {
    data: "okvion-printer-change:" + transport,
  }));
  hardware("usb");
  assert.equal(requests.length, 3, "повторное подключение кабеля учитывает ручную паузу");

  setReceiptExportSettings({ printer: "p83", transport: "bluetooth" });
  assert.equal(await bt.restoreBluetoothPrinter(), false);
  assert.equal(await bt.connectBluetoothPrinter("p83"), false);
  assert.equal(requests.length, 3);
  setReceiptExportSettings({ printer: "system", transport: "bluetooth" });
  answer = { ok: true, connected: true, name: "Classic Printer", deviceId: "bt-1" };
  assert.equal(await bt.connectBluetoothPrinter("system"), true);
  assert.equal(requests.at(-1).action, "connect");
  assert.equal(requests.at(-1).transport, "bluetooth");
  const bytes = Uint8Array.from({ length: 128 * 1024 }, (_, i) => i % 256);
  await bt.sendBluetoothPrinterData(bytes);
  assert.equal(requests.at(-1).transport, "bluetooth");
  assert.equal(requests.at(-1).deviceId, "bt-1");
  assert.deepEqual(Uint8Array.from(atob(requests.at(-1).data), c => c.charCodeAt(0)), bytes);
  answer = { ok: false, connected: false, error: "Нет связи" };
  await assert.rejects(bt.sendBluetoothPrinterData(bytes), /Нет связи/);
  assert.equal(bt.getBluetoothPrinterSnapshot().status, "disconnected");
  assert.equal(bt.getBluetoothPrinterSnapshot().printing, false);
  assert.equal(requests.filter(r => r.action === "print").length, 3);
  answer = { ok: true, connected: true, name: "Classic Printer", deviceId: "bt-1" };
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(await bt.restoreBluetoothPrinter(), true);
  assert.equal(requests.at(-1).action, "restore");
  assert.equal(requests.at(-1).transport, "bluetooth");
  assert.equal(requests.filter(r => r.action === "print").length, 3);

  const previous = requests.length;
  document.hidden = true;
  hardware("bluetooth");
  document.hidden = false;
  hardware("usb");
  assert.equal(requests.length, previous, "учитываются видимость окна и активный способ печати");
  answer = { ok: false, connected: false, reconnect: "permission-denied", error: "Нет доступа" };
  hardware("bluetooth");
  hardware("bluetooth");
  assert.equal(await bt.restoreBluetoothPrinter(), false);
  assert.equal(requests.length, previous + 1);
  assert.equal(bt.getBluetoothPrinterRestoreState("system").needsPermission, true);
  answer = { ok: true, connected: true, name: "Classic Printer", deviceId: "bt-1" };
  hardware("bluetooth");
  assert.equal(await bt.restoreBluetoothPrinter(), true);
  assert.equal(bt.getBluetoothPrinterRestoreState("system").needsPermission, false);
  assert.deepEqual(requests.slice(previous).map(r => r.action), ["restore", "restore"]);

  const sending = bt.sendBluetoothPrinterData(bytes);
  hardware("bluetooth");
  hardware("bluetooth");
  assert.equal(requests.at(-1).action, "print");
  await sending;
  await bt.restoreBluetoothPrinter();
  assert.deepEqual(requests.slice(previous + 2).map(r => r.action), ["print", "restore"]);

  await bt.disconnectBluetoothPrinter();
  assert.equal(requests.at(-1).forget, false, "временное отключение сохраняет выбор");
  assert.equal(await bt.restoreBluetoothPrinter(), true);
  assert.equal(requests.at(-1).action, "restore");
  assert.equal(bt.getBluetoothPrinterSnapshot().deviceId, "bt-1");
  answer = { ...answer, deviceId: "bt-2" };
  const selecting = bt.connectBluetoothPrinter("system", { chooseDevice: true });
  assert.equal(await bt.restoreBluetoothPrinter(), false, "автопечать не ждёт выбора нового принтера");
  await selecting;
  assert.equal(bt.getBluetoothPrinterSnapshot().deviceId, "bt-2");
  await bt.disconnectBluetoothPrinter({ pauseReconnect: true });
  const paused = requests.length;
  hardware("bluetooth");
  assert.equal(await bt.restoreBluetoothPrinter(), false);
  assert.equal(requests.length, paused);
  assert.equal(bt.getBluetoothPrinterRestoreState().paused, true);

  await t.test("USB определяет профиль до первой отправки, отмена сохраняет прежний принтер", async () => {
    setReceiptExportSettings({ printer: "browser" });
    answer = { ok: true, connected: true, model: "p83", name: "Xprinter P83CC", deviceId: "usb-2" };
    assert.equal(await usb.connectAutoUsbPrinter(), true);
    assert.equal(requests.at(-1).model, "auto");
    const active = usb.getP83UsbPrinterSnapshot();
    assert.equal(active.deviceName, "Xprinter P83CC");
    assert.equal(active.model, "p83");
    assert.equal(saved.get("okvion.nativePrinter.usb"), "p83");
    setReceiptExportSettings({ printer: "p83", transport: "usb" });
    answer = { ok: false, connected: true, cancelled: true, error: "Подключение отменено." };
    assert.equal(await usb.connectAutoUsbPrinter(), false);
    assert.deepEqual(usb.getP83UsbPrinterSnapshot(), active);
    answer = { ok: false, connected: true, reconnect: "unsupported", error: "Системная печать" };
    assert.equal(await usb.connectAutoUsbPrinter(), false);
    assert.equal(usb.getP83UsbPrinterSnapshot().deviceId, active.deviceId);
    assert.equal(usb.getP83UsbPrinterSnapshot().status, "connected");
    assert.equal(usb.getP83UsbPrinterSnapshot().error, "Системная печать");
    answer = { ok: true, connected: true, model: "usb-escpos", name: "POS-80", deviceId: "usb-3" };
    assert.equal(await usb.connectAutoUsbPrinter(), true);
    assert.equal(usb.getP83UsbPrinterSnapshot().model, "usb-escpos");
    assert.equal(saved.get("okvion.nativePrinter.usb"), "usb-escpos");
    setReceiptExportSettings({ printer: "usb-escpos", transport: "usb" });
    await usb.disconnectP83UsbPrinter();
    assert.equal(await usb.restoreP83UsbPrinter(), true);
    assert.equal(requests.at(-1).model, "usb-escpos");
    assert.equal(requests.at(-1).action, "restore");
  });

  await t.test("Выбор Bluetooth Classic не запускает параллельное восстановление USB", async () => {
    answer = { ok: false, connected: false, cancelled: true };
    const cancel = bt.connectAutoBluetoothPrinter();
    hardware("usb");
    assert.equal(await cancel, false);
    assert.equal(requests.at(-1).transport, "bluetooth");
    assert.equal(bt.getBluetoothPrinterSnapshot().error, "");
    assert.equal(bt.getBluetoothPrinterRestoreState().paused, true);
    answer = { ok: true, connected: true, model: "p83", deviceId: "invalid" };
    assert.equal(await bt.connectAutoBluetoothPrinter(), false);
    assert.equal(bt.getBluetoothPrinterSnapshot().status, "disconnected");
    answer = { ok: true, connected: true, model: "system", name: "POS58", deviceId: "bt-3" };
    assert.equal(await bt.connectAutoBluetoothPrinter(), true);
    assert.equal(requests.at(-1).model, "auto");
    assert.equal(bt.getBluetoothPrinterSnapshot().model, "system");
    assert.equal(saved.get("okvion.nativePrinter.bluetooth"), "system");
    assert.ok(requests.slice(paused).every(r => r.action !== "print"), "проверка не печатает чек");
    setReceiptExportSettings({ printer: "system", transport: "bluetooth" });
    await usb.disconnectP83UsbPrinter();
    assert.equal(requests.at(-1).transport, "usb");
    assert.equal(bt.getBluetoothPrinterSnapshot().status, "connected");
    await bt.sendBluetoothPrinterData(bytes);
    assert.equal(requests.at(-1).model, "system");
    assert.equal(requests.at(-1).deviceId, "bt-3");
  });

  const switchPoint = id => saved.set("sales_app_workspace", JSON.stringify({ dataAccountId: id }));
  for (const [transport, model, driver] of [
    ["bluetooth", "system", {
      restore: bt.restoreBluetoothPrinter, disconnect: bt.disconnectBluetoothPrinter,
      connect: bt.connectAutoBluetoothPrinter, snapshot: bt.getBluetoothPrinterSnapshot,
      send: () => bt.sendBluetoothPrinterData(bytes),
    }],
    ["usb", "p83", {
      restore: usb.restoreP83UsbPrinter, disconnect: usb.disconnectP83UsbPrinter,
      connect: usb.connectAutoUsbPrinter, snapshot: usb.getP83UsbPrinterSnapshot,
      send: () => usb.sendP83UsbPrinterData([bytes]),
    }],
  ]) {
    await t.test("Android выбирает только аппарат текущей точки по ID · " + transport, async () => {
      const settings = { printer: model, transport };
      const printer = deviceId => ({ ok: true, connected: true, model, name: "Одинаковое имя", deviceId });
      const first = transport + "-1", second = transport + "-2";
      await driver.disconnect();
      switchPoint(51);
      setReceiptExportSettings({ ...settings, deviceId: first });
      answer = printer(first);
      assert.equal(await driver.restore(), true);
      assert.equal(requests.at(-1).deviceId, first);
      switchPoint(52);
      setReceiptExportSettings(settings);
      const count = requests.length;
      assert.equal(await driver.restore(), false);
      await assert.rejects(driver.send(), /привязк/);
      assert.equal(requests.length, count, "нет ID у точки, не используем последний принтер");
      assert.equal(await driver.connect(), false);
      assert.match(driver.snapshot().error, /другой точке/);
      assert.equal(requests.at(-1).action, "disconnect");

      setReceiptExportSettings({ ...settings, deviceId: second });
      assert.equal(await driver.restore(), false, "старый мост вернул аппарат другой точки");
      assert.equal(requests.at(-2).deviceId, second);
      assert.equal(requests.at(-1).action, "disconnect");
      assert.equal(driver.snapshot().status, "disconnected");
      answer = printer(second);
      assert.equal(await driver.connect(), true);
      await driver.send();
      assert.equal(requests.at(-1).deviceId, second);
      await driver.disconnect({ pauseReconnect: true });

      switchPoint(51);
      answer = printer(first);
      assert.equal(await driver.restore(), true);
      assert.equal(requests.at(-1).deviceId, first);
      await driver.send();
      assert.equal(requests.at(-1).deviceId, first);
      await driver.disconnect();
      switchPoint(52);
      assert.equal(await driver.restore(), false, "ручная пауза сохраняется только во второй точке");
      answer = printer(second);
      assert.equal(await driver.connect(), true);
      await driver.disconnect();
      const restoring = driver.restore();
      switchPoint(51);
      assert.equal(await restoring, false, "при смене точки игнорируем запоздалый ответ");
      assert.equal(driver.snapshot().status, "disconnected");
      assert.equal(requests.at(-1).action, "disconnect");
    });
  }
});
