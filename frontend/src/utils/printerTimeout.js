// Bound one hardware operation, not a whole receipt. A long receipt can keep
// making progress. A timed-out write may have reached the printer; never retry it.
export async function printerIO(operation, { timeout = 15_000, onLate } = {}) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new DOMException("Принтер не ответил вовремя.", "TimeoutError"));
      // An open/connect may still succeed after we gave up. Release only its own handle.
      if (onLate) operation.then(onLate).catch(() => {});
    }, timeout);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
