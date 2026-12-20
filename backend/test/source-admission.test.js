import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import mongoose from 'mongoose';
const database = 'clipforge_admission_' + randomUUID().replaceAll('-', '');
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/' + database;
process.env.CLIPFORGE_QUEUE_PREFIX = database;
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();
const { Video, Moment, VideoDeletionJournal } = await import('../src/models/media.js');
const { User } = await import('../src/models/user.js');
const { Short, Edit } = await import('../src/models/shorts.js');
const { startExport } = await import('../src/modules/edits/edits.render.js');
const { shortEdl } = await import('../src/modules/shorts/edl.js');
const { claimVideoLease, releaseVideoLease } = await import('../src/jobs/videoLease.js');
const { withSourceAdmission, recoverSourceAdmission } = await import('../src/jobs/sourceAdmission.js');
before(async () => { await mongoose.connect(process.env.MONGO_URI); await Short.init(); });
after(async () => { if (mongoose.connection.name === database) await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
async function fixture() {
  const userId = new mongoose.Types.ObjectId();
  await User.create({ _id: userId, name: 'Admission owner', email: randomUUID()+'@example.test', passwordHash: 'unused' });
  const video = await Video.create({ userId, title: 'Admission source', sourceType: 'upload', status: 'ready', meta: { duration: 40 } });
  const moment = await Moment.create({ userId, videoId: video._id, state: 'confirmed', start: 0, end: 18 });
  const short = await Short.create({ userId, videoId: video._id, momentId: moment._id, status: 'draft', delivery: 0, attempt: 0 });
  const edit = await Edit.create({ userId, shortId: short._id, version: 1, edl: shortEdl({ videoId: video._id, momentId: moment._id, start: 0, end: 18, layout: 'gameplay_full' }, 40) });
  await Short.updateOne({ userId, _id: short._id }, { $set: { editId: edit._id, editRevision: 1 } });
  return { userId, video, short, edit };
}
test('sibling admission keeps deletion excluded when the active render lease releases at acceptance', async t => {
  const f = await fixture();
  const lease = await claimVideoLease(f.userId, f.video._id, 'render');
  const original = Short.findOneAndUpdate.bind(Short);
  let checked = false;
  t.mock.method(Short, 'findOneAndUpdate', (filter, update, ...args) => {
    if (update.$set?.status !== 'approved') return original(filter, update, ...args);
    return { lean: async () => {
      assert.ok((await Video.findById(f.video._id)).sourceAdmission);
      await releaseVideoLease(lease);
      await assert.rejects(claimVideoLease(f.userId, f.video._id, 'delete'), { code: 'SOURCE_ADMISSION_BUSY' });
      checked = true;
      return original(filter, update, ...args).lean();
    } };
  });
  const result = await startExport(f.userId, f.edit._id, 1);
  assert.equal(result.status, 'approved'); assert.equal(checked, true);
  assert.equal((await Video.findById(f.video._id)).sourceAdmission, undefined);
  const { deleteVideoForUser } = await import('../src/modules/videos/videos.delete.js');
  await assert.rejects(deleteVideoForUser(f.userId, f.video._id), { code: 'VIDEO_IN_USE' });
  assert.ok(await Video.exists({ userId: f.userId, _id: f.video._id }));
});
test('deletion wins before admission; no accepted render is created', async () => {
  const f = await fixture();
  const lease = await claimVideoLease(f.userId, f.video._id, 'delete');
  await assert.rejects(startExport(f.userId, f.edit._id, 1), { code: 'DELETE_IN_PROGRESS' });
  assert.equal((await Short.findById(f.short._id)).delivery, 0);
  await releaseVideoLease(lease);
});
test('multi-source partial acquisition releases only its own gate; uncertain acknowledgement retains exact recovery tokens', async t => {
  const f = await fixture();
  const other = await Video.create({ userId: f.userId, title: 'Second', sourceType: 'upload' });
  const ids = [f.video._id, other._id].sort((a,b) => String(a).localeCompare(String(b)));
  await Video.updateOne({ userId: f.userId, _id: ids[1] }, { $set: { sourceAdmission: { token: 'other-executor' } } });
  await assert.rejects(withSourceAdmission(f.userId, ids, async () => assert.fail('must not start')), { code: 'SOURCE_ADMISSION_BUSY' });
  assert.equal((await Video.findById(ids[0])).sourceAdmission, undefined);
  assert.equal((await Video.findById(ids[1])).sourceAdmission.token, 'other-executor');
  await recoverSourceAdmission({ userId: f.userId, videoId: ids[1], expectedToken: 'other-executor', confirmExecutorsStopped: true });
  const original = Video.updateOne.bind(Video);
  let lost = false;
  const mock = t.mock.method(Video, 'updateOne', async (filter, update, ...args) => {
    const result = await original(filter, update, ...args);
    if (!lost && update.$set?.sourceAdmission) { lost = true; throw Object.assign(new Error('Lost acknowledgement'), { name: 'MongoNetworkError' }); }
    return result;
  });
  await assert.rejects(withSourceAdmission(f.userId, ids, async () => {}), /Lost acknowledgement/);
  mock.mock.restore();
  const retained = await Video.findById(ids[0]);
  assert.ok(retained.sourceAdmission.token);
  await assert.rejects(recoverSourceAdmission({ userId: f.userId, videoId: ids[0], expectedToken: retained.sourceAdmission.token }), { code: 'NEEDS_RECOVERY' });
  await recoverSourceAdmission({ userId: f.userId, videoId: ids[0], expectedToken: retained.sourceAdmission.token, confirmExecutorsStopped: true });
  await withSourceAdmission(f.userId, ids, async () => {
    for (const id of ids) await assert.rejects(claimVideoLease(f.userId, id, 'delete'), { code: 'SOURCE_ADMISSION_BUSY' });
    assert.equal(await VideoDeletionJournal.countDocuments({ userId: f.userId }), 0);
  });
});

test('worker defers only active render contention and preserves exact attempt identity', async () => {
  const { processRender } = await import('../src/jobs/renderWorker.js');
  const f = await fixture();
  await Short.updateOne({ userId: f.userId, _id: f.short._id }, { $set: { status: 'approved', attempt: 1, delivery: 1, renderVideoIds: [f.video._id], renderRevision: 1 } });
  const lease = await claimVideoLease(f.userId, f.video._id, 'render');
  let deferred = 0, renders = 0;
  const data = { shortId: String(f.short._id), userId: String(f.userId), delivery: 1, attempt: 1 };
  await assert.rejects(processRender({ data, moveToDelayed: async (at, token) => {
    assert.equal(token, 'actual-worker-token'); assert.ok(at >= Date.now()+4000); deferred++;
  } }, { workerToken: 'actual-worker-token', render: async () => { renders++; } }), { name: 'DelayedError' });
  const row = await Short.findById(f.short._id).lean();
  assert.equal(row.status, 'approved'); assert.equal(row.attempt, 1); assert.equal(row.delivery, 1);
  assert.equal(row.attemptToken, undefined); assert.equal(deferred, 1); assert.equal(renders, 0);
  await releaseVideoLease(lease);
  const deletion = await claimVideoLease(f.userId, f.video._id, 'delete');
  await assert.rejects(processRender({ data, moveToDelayed: async () => { deferred++; } }, { workerToken: 'actual-worker-token' }), { code: 'DELETE_IN_PROGRESS' });
  assert.equal(deferred, 1, 'Deletion must not become ordinary delayed contention');
  await releaseVideoLease(deletion);
});
