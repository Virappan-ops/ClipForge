import assert from 'node:assert/strict';
import test from 'node:test';
import { VideoLease } from '../src/models/media.js';
import { Short } from '../src/models/shorts.js';
import { withOrderedVideoLeases } from '../src/jobs/videoLease.js';

test('partial ordered acquisition releases only acquired leases without starting work', async (t) => {
  const acquired = [];
  const released = [];
  t.mock.method(VideoLease.collection, 'createIndex', async () => {});
  t.mock.method(VideoLease, 'create', async (row) => {
    if (row.videoId === 'b') throw new Error('second acquisition failed');
    acquired.push(row.videoId);
    return { ...row, _id: 'lease-a' };
  });
  t.mock.method(Short, 'exists', async () => null);
  t.mock.method(VideoLease, 'deleteOne', async (query) => {
    released.push(query);
    return { deletedCount: 1 };
  });
  let started = false;
  await assert.rejects(withOrderedVideoLeases('owner', ['b', 'a'], 'render', async () => {
    started = true;
  }), /second acquisition failed/);
  assert.equal(started, false);
  assert.deepEqual(acquired, ['a']);
  assert.equal(released.length, 1);
  assert.equal(released[0].videoId, 'a');
  assert.equal(released[0].userId, 'owner');
  assert.ok(released[0].token);
});
