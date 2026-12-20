import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import test, { after, before } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const database = 'clipforge_social_e_test_' + randomUUID().replaceAll('-', '');
Object.assign(process.env, {
  NODE_ENV: 'test',
  MONGO_URI: 'mongodb://127.0.0.1:27017/' + database,
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  TOKEN_ENC_KEY: randomBytes(32).toString('base64'),
  GOOGLE_CLIENT_ID: 'mock',
  GOOGLE_CLIENT_SECRET: 'fixture',
  GOOGLE_REDIRECT_URI: 'http://127.0.0.1:4000/api/social/callback/youtube',
});

const { app } = await import('../src/app.js');
const { User } = await import('../src/models/user.js');
const { PermissionRecord, Video } = await import('../src/models/media.js');
const { Short } = await import('../src/models/shorts.js');
const { Post, SocialAccount } = await import('../src/models/social.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { attemptPath } = await import('../src/modules/shorts/shorts.media.js');
const { tokenCrypto } = await import('../src/modules/social/tokenCrypto.js');

let ownerA;
let ownerB;
let authA;
let authB;
let video;
let account;
let source;
const cleanup = [];
const checklist = { rights: true, channel: true, metadata: true, audience: true, disclosures: true };

before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await Promise.all([SocialAccount.init(), Post.init(), Short.init()]);
  [ownerA, ownerB] = await User.create([
    { name: 'Pub A', email: 'pub-a@test.example', passwordHash: 'unused' },
    { name: 'Pub B', email: 'pub-b@test.example', passwordHash: 'unused' },
  ]);
  const [tokA, tokB] = await Promise.all([signAccessToken(ownerA.id), signAccessToken(ownerB.id)]);
  authA = { Authorization: `Bearer ${tokA}` };
  authB = { Authorization: `Bearer ${tokB}` };

  await mkdir(mediaRoot, { recursive: true });
  source = path.join(mediaRoot, `${randomUUID()}.mp4`);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=navy:s=160x90:d=2', '-c:v', 'libx264', source]);
  cleanup.push(source);

  video = await Video.create({ userId: ownerA._id, title: 'Publish Source', sourceType: 'upload', filePath: source });
  await PermissionRecord.create({
    userId: ownerA._id,
    videoId: video._id,
    type: 'self-recorded',
    attestedBy: ownerA._id,
    attestedAt: new Date(),
  });

  const acctId = new mongoose.Types.ObjectId();
  account = await SocialAccount.create({
    _id: acctId,
    userId: ownerA._id,
    platform: 'youtube',
    externalId: 'UC' + 'y'.repeat(22),
    displayName: 'Creator Channel',
    status: 'connected',
    credentialVersion: 1,
    expiresAt: new Date(Date.now() + 600_000),
    accessTokenEnc: tokenCrypto().seal('mock-access', ownerA.id, acctId.toString(), 'access'),
    refreshTokenEnc: tokenCrypto().seal('mock-refresh', ownerA.id, acctId.toString(), 'refresh'),
  });
});

after(async () => {
  try {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
    await Promise.all(cleanup.map((p) => rm(p, { force: true })));
  }
});

async function makeReadyShort(title = 'Ready Clip') {
  const short = await Short.create({
    userId: ownerA._id,
    videoId: video._id,
    momentId: new mongoose.Types.ObjectId(),
    title,
    status: 'ready',
    delivery: 1,
    attemptToken: randomUUID(),
  });
  const file = await attemptPath(short, short.attemptToken, { create: true });
  await copyFile(source, file);
  cleanup.push(file);
  await Short.updateOne({ _id: short._id }, { renderPath: file });
  return short;
}

test('Stage E: readiness checklist, batch schedule, reschedule, cancel, and worker claim race fencing', async () => {
  const draftShort = await Short.create({
    userId: ownerA._id,
    videoId: video._id,
    momentId: new mongoose.Types.ObjectId(),
    title: 'Draft Only',
    status: 'draft',
    delivery: 0,
  });

  const notReady = await request(app)
    .get(`/api/social/shorts/${draftShort._id}/readiness`)
    .set(authA)
    .expect(200);
  assert.equal(notReady.body.ready, false);
  assert.equal(notReady.body.checks.renderedMp4Ready, false);
  assert.equal(notReady.body.checks.youtubeConnected, true);

  const [s1, s2] = await Promise.all([makeReadyShort('Clip One'), makeReadyShort('Clip Two')]);

  const readyCheck = await request(app)
    .get(`/api/social/shorts/${s1._id}/readiness`)
    .set(authA)
    .expect(200);
  assert.equal(readyCheck.body.ready, true);
  assert.deepEqual(readyCheck.body.blockers, []);

  // Cross-account readiness blocked
  await request(app).get(`/api/social/shorts/${s1._id}/readiness`).set(authB).expect(404);

  const baseDate = new Date(Date.now() + 7_200_000).toISOString();
  const batchRes = await request(app)
    .post('/api/social/posts/batch')
    .set(authA)
    .send({
      accountId: String(account._id),
      startAt: baseDate,
      intervalMinutes: 60,
      checklist,
      madeForKids: false,
      synthetic: false,
      paidPromotion: false,
      items: [
        { shortId: String(s1._id), title: 'Batch One', description: 'First', hashtags: ['shorts'] },
        { shortId: String(s2._id), title: 'Batch Two', description: 'Second', hashtags: ['gta6'] },
      ],
    })
    .expect(202);

  assert.equal(batchRes.body.results.length, 2);
  assert.equal(batchRes.body.results[0].ok, true);
  assert.equal(batchRes.body.results[1].ok, true);
  const p1 = batchRes.body.results[0].post;
  const p2 = batchRes.body.results[1].post;
  const originalDelivery = (await Post.findOne({ userId: ownerA._id, _id: p1.id }).lean()).delivery;
  assert.equal(+new Date(p2.uploadAt) - +new Date(p1.uploadAt), 60 * 60_000);

  // Reschedule p1 cleanly
  const newTime = new Date(Date.now() + 10_800_000).toISOString();
  const resched = await request(app)
    .patch(`/api/social/posts/${p1.id}`)
    .set(authA)
    .send({ title: 'Batch One Renamed', uploadAt: newTime })
    .expect(200);
  assert.equal(resched.body.post.title, 'Batch One Renamed');
  assert.equal(resched.body.post.uploadAt, newTime);

  // Cross-account edit/cancel rejected
  await request(app).patch(`/api/social/posts/${p1.id}`).set(authB).send({ title: 'Hijack' }).expect(404);
  await request(app).post(`/api/social/posts/${p1.id}/cancel`).set(authB).expect(404);

  // Worker claim race fencing blocks cancel & reschedule once claimed
  await Post.updateOne({ _id: p2.id }, { $set: { claim: 'worker-1', claimUntil: new Date(Date.now() + 60_000) } });
  await request(app).patch(`/api/social/posts/${p2.id}`).set(authA).send({ title: 'Too Late' }).expect(409);
  await request(app).post(`/api/social/posts/${p2.id}/cancel`).set(authA).expect(409);

  // Unclaimed p1 can be safely cancelled and then re-scheduled at a new time
  const cancelled = await request(app).post(`/api/social/posts/${p1.id}/cancel`).set(authA).expect(200);
  assert.equal(cancelled.body.post.status, 'cancelled');

  // Re-scheduling s1 succeeds cleanly without UPLOAD_SLOT_CONFLICT
  const reschedAgain = await request(app)
    .post('/api/social/posts')
    .set(authA)
    .send({
      shortId: String(s1._id),
      accountId: String(account._id),
      title: 'Re-scheduled After Cancel',
      description: 'Fresh slot',
      hashtags: ['shorts'],
      uploadAt: new Date(Date.now() + 14_400_000).toISOString(),
      checklist,
      madeForKids: false,
      synthetic: false,
      paidPromotion: false,
    })
    .expect(202);
  assert.equal(reschedAgain.body.post.status, 'queued');
  const { processPublish } = await import('../src/jobs/publishWorker.js');
  let inserts = 0, chunks = 0;
  const youtube = {
    begin: async () => { inserts++; return 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=fixture'; },
    publish: async () => { chunks++; return { video: { id: 'mockVideo01', privacy: 'private', channelId: account.externalId } }; },
    updateVisibility: async () => { throw new Error('Public visibility is forbidden in this acceptance'); },
  };
  const now = () => new Date(Date.now() + 24 * 3600_000);
  await processPublish({ data: { userId: ownerA.id, postId: p1.id, delivery: originalDelivery } }, { youtube, now });
  assert.equal(inserts, 0, 'Superseded/cancelled delivery must not dispatch');
  await request(app).post(`/api/social/posts/${p1.id}/retry`).set(authA).send({}).expect(409);
  const accepted = await Post.findOne({ userId: ownerA._id, _id: reschedAgain.body.post.id });
  await processPublish({ data: { userId: ownerA.id, postId: accepted.id, delivery: accepted.delivery } }, { youtube, now });
  const completed = await Post.findOne({ userId: ownerA._id, _id: accepted.id }).lean();
  assert.equal(completed.status, 'private_review', JSON.stringify(completed));
  assert.equal(inserts, 1);
  assert.equal(chunks, 1);
  await processPublish({ data: { userId: ownerA.id, postId: accepted.id, delivery: accepted.delivery } }, { youtube, now });
  assert.equal(inserts, 1, 'Repeated worker delivery must not re-upload');
});
