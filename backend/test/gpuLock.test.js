import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withGpuLock } from '../src/jobs/gpuLock.js';

function mockRedis() {
  return {
    owner: null,
    async eval(_script, _count, _key, op, token) {
      if (op === 'claim' && this.owner) return 'busy';
      if (op !== 'claim' && this.owner !== token) return 'denied';
      this.owner = op === 'release' ? null : token;
      return 'ok';
    },
  };
}

test('GPU ownership excludes a second executor until confirmed completion', async () => {
  const client = mockRedis();
  const entered = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const first = withGpuLock(client, 'a', () => { entered.resolve(); return exit.promise; });
  await entered.promise;
  await assert.rejects(withGpuLock(client, 'b', assert.fail), /busy/);
  exit.resolve('finished');
  assert.equal(await first, 'finished');
  assert.equal(client.owner, null);
});

test('GPU cancellation and executor failure retain ownership', async () => {
  const control = new AbortController();
  const client = mockRedis();
  await assert.rejects(withGpuLock(client, 'a', () => {
    control.abort(new Error('cancelled'));
    return new Promise(() => {});
  }, control.signal), /cancelled/);
  await assert.rejects(withGpuLock(client, 'b', assert.fail), /busy/);
  const fresh = mockRedis();
  await assert.rejects(withGpuLock(fresh, 'b', () => { throw new Error('uncertain'); }), /uncertain/);
  assert.ok(fresh.owner);
});

test('Redis claim failure prevents any GPU callback', async () => {
  const client = { eval: async () => { throw new Error('Redis unavailable'); } };
  await assert.rejects(withGpuLock(client, 'a', assert.fail), /Redis unavailable/);
});
