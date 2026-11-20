import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import Redis from 'ioredis';

const script = readFileSync(new URL('../../../shared/gpu-lock.lua', import.meta.url), 'utf8');
const key = 'clipforge:gpu:0';

// Future NVENC caller owns this dedicated client and awaits connect() before use.
export function createGpuClient(url) {
  if (!url) throw new Error('GPU coordination requires the configured Redis URL');
  const client = new Redis(url, {
    lazyConnect: true, enableOfflineQueue: false, autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0, commandTimeout: 3000, connectTimeout: 3000,
  });
  if (Number(client.options.db) !== 0) throw new Error('GPU coordination requires Redis DB 0');
  return client;
}

// execute(signal) must resolve only after the supervised GPU executor exits.
export async function withGpuLock(client, jobId, execute, signal) {
  const token = randomUUID();
  async function requireOwnership(op) {
    const status = await client.eval(script, 1, key, op, token, jobId);
    if (status !== 'ok') throw new Error('Shared GPU lock: ' + status);
  }
  signal?.throwIfAborted();
  await requireOwnership('claim');
  const stop = new AbortController();
  const execution = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  async function heartbeat() {
    while (!stop.signal.aborted) {
      try {
        await delay(15000, undefined, { signal: stop.signal });
      } catch (error) {
        if (stop.signal.aborted) return;
        throw error;
      }
      await requireOwnership('renew');
    }
  }
  const watch = heartbeat();
  let onAbort;
  const cancellation = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    execution.throwIfAborted();
    const result = await Promise.race([execute(execution), watch, cancellation]);
    execution.throwIfAborted();
    stop.abort();
    await watch;
    signal?.throwIfAborted();
    await requireOwnership('release');
    return result;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stop.abort();
    await watch.catch(() => {});
  }
}
