import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();
const { createEngineClient } = await import('../src/jobs/aiEngineClient.js');
test('capability inspection permits the engine four-second provider probe budget', async () => {
  const engine = createEngineClient({ fetchImpl: async (_url, { signal }) => {
    await pause(3200, undefined, { signal });
    return new Response(JSON.stringify({ gpuLock: 'idle' }));
  } });
  assert.equal((await engine.health()).gpuLock, 'idle');
});
