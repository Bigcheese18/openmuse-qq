// Collects messages per group and hands them over as one batch when the group goes quiet (idle),
// when the first message has waited long enough (maxWait), or when the batch is full (maxMessages).
// Batches of the same group are processed one after another, in order.
export function createBatcher({ idleMs, maxWaitMs, maxMessages, onFlush, onError = () => {} }) {
  const open = new Map();
  const running = new Map();

  function flush(key) {
    const batch = open.get(key);
    if (!batch) return running.get(key) ?? Promise.resolve();
    open.delete(key);
    clearTimeout(batch.idle);
    clearTimeout(batch.deadline);
    const next = (running.get(key) ?? Promise.resolve())
      .then(() => onFlush(key, batch.messages))
      .catch(error => onError(error, key));
    running.set(key, next);
    next.then(() => { if (running.get(key) === next) running.delete(key); });
    return next;
  }

  function push(key, message) {
    let batch = open.get(key);
    if (!batch) {
      batch = { messages: [], idle: null, deadline: setTimeout(() => flush(key), maxWaitMs) };
      open.set(key, batch);
    }
    batch.messages.push(message);
    clearTimeout(batch.idle);
    if (batch.messages.length >= maxMessages) { flush(key); return; }
    batch.idle = setTimeout(() => flush(key), idleMs);
  }

  async function flushAll() {
    await Promise.all([...open.keys()].map(flush));
    await Promise.all([...running.values()]);
  }

  return { push, flush, flushAll, get pending() { return [...open.values()].reduce((sum, batch) => sum + batch.messages.length, 0); } };
}
