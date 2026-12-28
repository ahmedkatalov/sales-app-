import { printerIO } from "./printerTimeout.js";

const p83StatusRequest = Uint8Array.of(0x64, 0x10, 0, 0, 0, 0, 0, 0, 0, 0x9b);
const p83BatchProbe = Uint8Array.of(...p83StatusRequest, ...p83StatusRequest);
const p83StatusReply = 0xff;
const p83StatusTimeout = 700;
const p83RasterCommand = 0x03;
// Astra reports physical printing, cutting and feeding separately from queue flags.
const p83MotionFlags = 0x07;
const p83MotionTimeout = 5000;
const p83StatusInterval = 350;

const minimumPayload = 20;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Listen throughout the job. A cover or paper error may arrive between two rows,
// and the next solicited status can already be clear by the time we read it.
function monitor(active) {
  const characteristic = active.notifications;
  let packet = new Uint8Array();
  let pending, fault;
  const onData = (event) => {
    const value = event.target.value;
    if (!value?.byteLength) return;
    const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const next = new Uint8Array(packet.length + chunk.length);
    next.set(packet);
    next.set(chunk, packet.length);
    packet = next;
    while (packet.length >= 5) {
      const start = packet.indexOf(0x64);
      if (start !== 0) {
        packet = packet.subarray(start < 0 ? packet.length : start);
        continue;
      }
      const payloadLength = packet[3] | (packet[4] << 8);
      if (payloadLength > 128) {
        packet = packet.subarray(1);
        continue;
      }
      const frameLength = payloadLength + 10;
      if (packet.length < frameLength) return;
      if (packet[frameLength - 1] !== 0x9b) {
        packet = packet.subarray(1);
        continue;
      }
      // Other printer notifications can arrive before the status reply.
      if (packet[1] === p83StatusReply && payloadLength >= 3) {
        const status = { activity: packet[5], faults: packet[7] };
        if (status.faults & 0x0d) fault = status;
        pending?.(status);
      }
      packet = packet.subarray(frameLength);
    }
  };
  characteristic.addEventListener("characteristicvaluechanged", onData);

  async function request(write, probe = false) {
    const statuses = [];
    let finish, timer;
    const response = new Promise(resolve => { finish = resolve; });
    pending = status => {
      statuses.push(status);
      if (statuses.length >= (probe ? 2 : 1) || fault) finish();
    };
    active.cancelStatusRead = finish;
    try {
      await write(probe ? p83BatchProbe : p83StatusRequest);
      timer = setTimeout(finish, p83StatusTimeout);
      await response;
      return statuses;
    } finally {
      clearTimeout(timer);
      active.cancelStatusRead = pending = null;
    }
  }

  return {
    request,
    checkFaults: afterSending => checkP83Faults(fault, afterSending),
    close: () => characteristic.removeEventListener("characteristicvaluechanged", onData),
  };
}

function checkP83Faults(status, afterSending = false) {
  if (!status) return;
  const retry = afterSending
    ? "Перед повтором проверьте, вышел ли чек полностью."
    : "Затем повторите печать.";
  if (status.faults & 1) throw new Error(`Закройте крышку принтера P83. ${retry}`);
  if (status.faults & 8) throw new Error(`Вставьте бумагу в P83. ${retry}`);
  if (status.faults & 4) throw new Error(`P83 перегрелся. Дайте ему остыть. ${retry}`);
}

function hasP83Motion(status) {
  return Boolean(status?.activity & p83MotionFlags);
}

async function waitForIdle(read, status, afterSending) {
  const deadline = Date.now() + (afterSending ? 12_000 : p83MotionTimeout);
  while (hasP83Motion(status)) {
    if (Date.now() >= deadline) {
      throw new Error(afterSending
        ? "P83 не подтвердил завершение печати. Проверьте ленту перед повтором."
        : "P83 ещё печатает или подаёт бумагу. Новый чек не отправлен.");
    }
    await delay(p83StatusInterval);
    // Silence is not an idle response. Only status queries can be repeated.
    status = (await read()).at(-1) ?? status;
  }
}

// Combine complete raster packets only after the printer has answered two
// adjacent requests. Job delimiters and the feed always remain separate writes.
function nextBatch(frames, first, limit) {
  const frame = frames[first];
  let end = first + 1, length = frame.length;
  if (frame[1] === p83RasterCommand) {
    while (end < frames.length && frames[end][1] === p83RasterCommand && length + frames[end].length <= limit) {
      length += frames[end++].length;
    }
  }
  if (end === first + 1) return { bytes: frame, end };
  const bytes = new Uint8Array(length);
  for (let i = first, offset = 0; i < end; i++) {
    bytes.set(frames[i], offset);
    offset += frames[i].length;
  }
  return { bytes, end };
}

export async function sendP83Frames(active, frames, { compatible = false, interrupted, check, progress }) {
  const started = Date.now();
  const status = monitor(active);
  const size = active.device.gatt.maxWriteWithoutResponseSize;
  const reported = Number.isInteger(size) && size >= minimumPayload ? Math.min(size, 512) : null;
  let sending = false;
  let writes = 0;

  async function write(bytes, batched = false) {
    // A device fault can interrupt the job between commands, never in the
    // middle of a fragmented command on a still-connected channel.
    status.checkFaults(sending);
    const limit = active.withResponse ? (active.ackLimit ?? 512)
      : (compatible ? minimumPayload : reported ?? minimumPayload);
    const raster = bytes[1] === p83RasterCommand;
    // Unacknowledged writes still respect the link's payload limit. Pace a
    // short burst by elapsed time, not an extra 8 ms after every 20-byte write.
    let burstStart = performance.now(), burstBytes = 0;
    for (let offset = 0; offset < bytes.length; offset += limit) {
      check();
      const chunk = bytes.subarray(offset, offset + limit);
      try {
        if (active.withResponse) await printerIO(active.channel.writeValueWithResponse(chunk));
        else await printerIO(active.channel.writeValueWithoutResponse(chunk));
        writes++;
      } catch (error) {
        // Only a rejected length on the very first chunk permits a smaller write.
        if (active.withResponse && !batched && !offset && error?.name === "InvalidModificationError" && chunk.length > minimumPayload) {
          active.ackLimit = minimumPayload;
          active.batchSize = 0;
          return write(bytes);
        }
        throw new Error(interrupted, { cause: error });
      }
      if (!active.withResponse) {
        burstBytes += chunk.length;
        if (compatible || !raster || burstBytes >= 100 || offset + chunk.length >= bytes.length) {
          const wait = compatible ? 8 : 8 - (performance.now() - burstStart);
          if (wait > 0) await delay(wait);
          burstStart = performance.now();
          burstBytes = 0;
        }
      }
    }
    check();
    status.checkFaults(sending);
  }

  async function read(probe = false) {
    const replies = await status.request(write, probe);
    check();
    status.checkFaults(sending);
    return replies;
  }

  try {
    progress("Проверяем P83…");
    const probe = !compatible && active.withResponse && active.batchSize === undefined;
    let replies;
    try {
      replies = await read(probe);
    } catch (error) {
      if (!probe || error.cause?.name !== "InvalidModificationError") throw error;
      replies = await read();
    }
    if (probe) active.batchSize = replies.length >= 2 ? reported ?? 244 : 0;
    const before = replies.at(-1);
    await waitForIdle(read, before, false);

    sending = true;
    let nextUpdate = 0;
    for (let i = 0; i < frames.length;) {
      const { bytes, end } = nextBatch(frames, i, compatible ? 0 : active.batchSize || 0);
      if (Date.now() >= nextUpdate) {
        progress("Передаём чек · " + Math.floor(100 * i / frames.length) + "%");
        nextUpdate = Date.now() + 400;
      }
      const batched = end > i + 1;
      try {
        await write(bytes, batched);
      } catch (error) {
        // A rejected batch may still fit as complete individual commands.
        if (!batched || error.cause?.name !== "InvalidModificationError") throw error;
        active.batchSize = 0;
        continue;
      }
      i = end;
    }

    progress("Проверяем подачу бумаги…");
    // Give the printer a moment to process the final command before reading idle.
    await delay(120);
    let after = (await read()).at(-1);
    if (!after && before) {
      after = (await read()).at(-1);
      if (!after) throw new Error("P83 перестал отвечать после передачи. Проверьте ленту перед повтором.");
    }
    await waitForIdle(read, after, true);
    return { idleConfirmed: Boolean(after), elapsedMs: Date.now() - started, writes };
  } finally {
    status.close();
  }
}
