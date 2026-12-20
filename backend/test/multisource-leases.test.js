import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { VideoLease } from '../src/models/media.js';
import { Short } from '../src/models/shorts.js';
import { claimVideoLease, recoverStaleVideoLease, releaseVideoLease, withOrderedVideoLeases } from '../src/jobs/videoLease.js';

test('secondary lease recovery fences the exact attempt and retains uncertain legacy work', async t => {
  const database = 'clipforge_lease_binding_' + randomUUID().replaceAll('-', '');
  await mongoose.connect('mongodb://127.0.0.1:27017/' + database);
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  const userId = new mongoose.Types.ObjectId();
  const ids = [0, 1, 2].map(() => new mongoose.Types.ObjectId()).sort((a, b) => String(a).localeCompare(String(b)));
  let captured;
  await withOrderedVideoLeases(userId, ids, 'render', async (verify, signal, first, leases) => {
    captured = leases;
    assert.equal(leases.length, 3);
    await verify();
    assert.equal(signal.aborted, false);
    const bindings = leases.map(({ videoId, token }) => ({ videoId, token }));
    const row = await Short.create({ userId, videoId: ids[0], renderVideoIds: ids, status: 'rendering',
      delivery: 1, attempt: 1, attemptToken: 'attempt-one', renderLeaseToken: first.token, renderLeaseBindings: bindings });
    const secondary = leases[1];
    await assert.rejects(releaseVideoLease(secondary), { code: 'NEEDS_RECOVERY' });
    await VideoLease.updateOne({ _id: secondary._id }, { $set: { leaseUntil: new Date(0) } });
    const recovery = { userId, videoId: secondary.videoId, expectedToken: secondary.token };
    await assert.rejects(recoverStaleVideoLease(recovery), /stopped/);
    assert.ok(await VideoLease.exists({ _id: secondary._id }));
    await recoverStaleVideoLease({ ...recovery, confirmExecutorsStopped: true });
    const retired = await Short.findOne({ _id: row._id, userId }).lean();
    assert.equal(retired.status, 'approved');
    assert.equal(retired.attempt, 2);
    assert.equal(retired.renderLeaseBindings, undefined);
    assert.ok(retired.retiredTokens.includes('attempt-one'));
    const staleReady = await Short.updateOne({ _id: row._id, userId, delivery: 1, attempt: 1,
      attemptToken: 'attempt-one', renderLeaseBindings: bindings }, { $set: { status: 'ready' } });
    assert.equal(staleReady.matchedCount, 0);
    // A successor must survive cleanup by the old secondary token.
    const successor = await claimVideoLease(userId, secondary.videoId, 'render');
    await assert.rejects(releaseVideoLease(secondary), { code: 'NEEDS_RECOVERY' });
    assert.ok(await VideoLease.exists({ _id: successor._id, token: successor.token }));
    await releaseVideoLease(successor);
  }).catch(error => {
    // Wrapper cannot release the already-recovered token; it must fail closed.
    assert.equal(error.code, 'NEEDS_RECOVERY');
  });
  for (const lease of captured) {
    if (await VideoLease.exists({ _id: lease._id })) await releaseVideoLease(lease);
  }
  const legacyLease = await claimVideoLease(userId, ids[1], 'render');
  await Short.create({ userId, videoId: ids[0], renderVideoIds: ids, status: 'rendering',
    attemptToken: 'legacy-attempt', renderLeaseToken: 'unknown-primary' });
  await VideoLease.updateOne({ _id: legacyLease._id }, { $set: { leaseUntil: new Date(0) } });
  await assert.rejects(recoverStaleVideoLease({ userId, videoId: ids[1], expectedToken: legacyLease.token,
    confirmExecutorsStopped: true }), { code: 'NEEDS_RECOVERY' });
  assert.ok(await VideoLease.exists({ _id: legacyLease._id }));
});
