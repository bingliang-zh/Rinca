export class LlmBusyError extends Error {
  constructor() { super('LLM queue is full'); this.name = 'LlmBusyError'; this.code = 'LLM_BUSY'; }
}

// FIFO queue: one task owns a slot through its initial attempt and retries.
export function createLlmCallManager({ slots = 2, maxQueue = 6, retries = 2, onRetry = () => {} } = {}) {
  if (!Number.isInteger(slots) || slots < 1 || !Number.isInteger(maxQueue) || maxQueue < 0 || !Number.isInteger(retries) || retries < 0) throw new Error('Invalid LLM queue configuration');
  let active = 0;
  const queue = [];
  const drain = () => {
    while (active < slots && queue.length) {
      const { call, resolve, reject } = queue.shift();
      active++;
      (async () => {
        for (let attempt = 0; ; attempt++) {
          try { return await call(); }
          catch (error) {
            if (attempt >= retries) throw error;
            onRetry(attempt + 1, error);
          }
        }
      })().then(resolve, reject).finally(() => { active--; drain(); });
    }
  };
  return call => new Promise((resolve, reject) => {
    if (active >= slots && queue.length >= maxQueue) { reject(new LlmBusyError()); return; }
    queue.push({ call, resolve, reject }); drain();
  });
}
