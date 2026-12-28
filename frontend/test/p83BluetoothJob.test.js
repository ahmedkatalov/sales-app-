import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import { sendP83Frames } from "../src/utils/p83BluetoothJob.js";

const eventName = "characteristicvaluechanged";
const row = Uint8Array.of(0x64, 3, 0x40, 70, 0, ...new Uint8Array(74), 0x9b);
const feed = Uint8Array.of(0x64, 0, 0, 3, 0, 3, 0, 0, 0, 0, 0, 0, 0x9b);
const frames = [row, row, row, feed];

function printer(t, { withResponse = true, reply, onWrite, compatible } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const notifications = new EventTarget();
  const data = [], progress = [];
  let queries = 0;
  function notify(activity = 0, faults = 0) {
    const packet = Uint8Array.of(0x64, 0xff, 0, 3, 0, activity, 0, faults, 0, 0, 0, 0, 0x9b);
    // The browser may deliver one status split across several DataViews.
    for (const [offset, size] of [[0, 4], [4, 9]]) {
      notifications.value = new DataView(packet.buffer, offset, size);
      notifications.dispatchEvent(new Event(eventName));
    }
  }
  async function write(chunk) {
    if (chunk[0] === 0x64 && chunk[1] === 0x10) {
      for (let i = 0; i < chunk.length; i += 10) {
        queries++;
        if (reply) reply(queries, notify);
        else notify();
      }
    } else {
      onWrite?.(chunk, notify);
      data.push(chunk);
    }
  }
  const active = {
    device: { gatt: {} }, withResponse, notifications,
    channel: withResponse ? { writeValueWithResponse: write } : { writeValueWithoutResponse: write },
  };
  async function run(step = 350) {
    const result = sendP83Frames(active, frames, {
      compatible, check() {}, interrupted: "Обрыв связи", progress: value => progress.push(value),
    });
    let done = false;
    result.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 150 && !done; i++) {
      await setImmediate();
      if (!done) t.mock.timers.tick(step);
    }
    assert.ok(done, "печать должна завершаться за ограниченное время");
    assert.equal(getEventListeners(notifications, eventName).length, 0);
    assert.equal(active.cancelStatusRead, null);
    return result;
  }
  return { data, progress, run, active, queries: () => queries };
}

test("P83 ждёт окончания движения, в том числе при пропуске одного статуса", async t => {
  const job = printer(t, { reply(n, notify) {
    if (n !== 5) notify(n < 3 || n >= 8 ? 0 : 4);
  } });
  const report = await job.run();
  assert.equal(report.idleConfirmed, true);
  assert.equal(job.queries(), 8);
  assert.deepEqual(job.data.map(bytes => bytes.length), [240, 13]);
  assert.deepEqual(job.data.at(-1), feed);
  assert.match(job.progress.at(-1), /подачу/);
});

test("P83 не отправляет чек поверх предыдущего занятого задания", async t => {
  const job = printer(t, { reply: (_, notify) => notify(1) });
  await assert.rejects(job.run(), /Новый чек не отправлен/);
  assert.equal(job.data.length, 0);
});

test("P83 не сообщает об успехе при бесконечной подаче и не дублирует чек", async t => {
  const job = printer(t, { reply: (n, notify) => notify(n > 2 ? 2 : 0) });
  await assert.rejects(job.run(), /не подтвердил завершение/);
  assert.ok(Date.now() >= 12_000 && Date.now() < 14_000);
  assert.deepEqual(job.data.map(bytes => bytes.length), [240, 13]);
});

test("P83 замечает открытие крышки даже между запросами статуса", async t => {
  const job = printer(t, { withResponse: false, onWrite(_, notify) { notify(0, 1); notify(); } });
  await assert.rejects(job.run(), /крышку.*Перед повтором/);
  assert.deepEqual(job.data.flatMap(bytes => [...bytes]), [...row]);
});

test("P83 обрабатывает отсутствие бумаги до отправки и перегрев при подаче", async t => {
  let hot = false;
  const job = printer(t, { reply: (n, notify) => notify(0, hot ? (n > 4 ? 4 : 0) : 8) });
  await assert.rejects(job.run(), /бумагу/);
  assert.equal(job.data.length, 0);
  hot = true;
  await assert.rejects(job.run(), /перегрелся/);
  assert.deepEqual(job.data.at(-1), feed);
});

test("P83 без уведомлений принимает чек без ложного подтверждения выхода бумаги", async t => {
  const job = printer(t, { reply() {} });
  assert.equal((await job.run()).idleConfirmed, false);
  assert.deepEqual(job.data, frames);
});

test("P83 перестал отвечать после передачи, повторяется только запрос статуса", async t => {
  const job = printer(t, { reply(n, notify) { if (n <= 2) notify(); } });
  await assert.rejects(job.run(), /перестал отвечать/);
  assert.equal(job.queries(), 4);
  assert.deepEqual(job.data.map(bytes => bytes.length), [240, 13]);
});

test("P83 уменьшает пакет только при отклонении длины", async t => {
  let limit = 80;
  const job = printer(t, { onWrite(bytes) {
    if (bytes.length > limit) throw new DOMException("length", "InvalidModificationError");
  } });
  await job.run();
  assert.deepEqual(job.data, frames);
  job.data.length = 0;
  limit = 20;
  await job.run();
  assert.equal(job.data.length, 13);
  assert.deepEqual(job.data.flatMap(b => [...b]), frames.flatMap(b => [...b]));
});

test("P83 не повторяет запись при обрыве связи или зависшей передаче", async t => {
  let calls = 0;
  const job = printer(t, { onWrite() {
    calls++;
    throw new DOMException("device lost", "NetworkError");
  } });
  await assert.rejects(job.run(), /Обрыв связи/);
  assert.equal(calls, 1);
  job.active.channel.writeValueWithResponse = () => { calls++; return new Promise(() => {}); };
  await assert.rejects(job.run(), /Обрыв связи/);
  assert.equal(calls, 2);
});

for (const compatible of [false, true]) {
  test("P83 без подтверждений соблюдает предел 20 байт и интервалы " + (compatible ? "по частям" : "по строкам"), async t => {
    const job = printer(t, { withResponse: false, compatible });
    if (compatible) job.active.device.gatt.maxWriteWithoutResponseSize = 100;
    const report = await job.run(8);
    assert.equal(job.data.length, 13);
    assert.ok(job.data.every(chunk => chunk.length <= 20));
    assert.deepEqual(job.data.flatMap(b => [...b]), frames.flatMap(b => [...b]));
    // Three 80-byte rows, feed and two queries plus a 120 ms final settle.
    if (compatible) assert.equal(report.elapsedMs, 120 + 15 * 8);
    else assert.ok(report.elapsedMs <= 120 + 6 * 8);
  });
}
