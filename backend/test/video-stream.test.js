import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, symlink, unlink, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const database = `clipforge_t11b_test_${randomUUID().replaceAll('-', '')}`;
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = `mongodb://127.0.0.1:27017/${database}`;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');

const { app } = await import('../src/app.js');
const { closeEventTicketStore } = await import('../src/modules/events/events.tickets.js');
const { issuePlaybackTicket, PLAYBACK_TICKET_TTL_SECONDS } = await import('../src/modules/videos/videos.playback.js');
const { User } = await import('../src/models/user.js');
const { Video, VideoDeletionJournal } = await import('../src/models/media.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { verifyAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { issueSession, logout } = await import('../src/modules/auth/auth.service.js');
const bytes = Buffer.from('0123456789');
const fixtures = [];
const existsThenRemove = (file) => unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });

before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await mkdir(mediaRoot, { recursive: true });
});
after(async () => {
  try {
    for (const file of fixtures) await existsThenRemove(file);
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await closeEventTicketStore();
    await mongoose.disconnect();
  }
});

async function fixture() {
  const [owner, stranger] = await User.create(['owner', 'stranger'].map((name) => ({
    name, email: `${randomUUID()}@example.test`, passwordHash: 'fixture',
  })));
  const videoId = new mongoose.Types.ObjectId();
  const hash = 'a'.repeat(64);
  const filePath = path.join(mediaRoot, `${randomUUID()}.mp4`);
  const proxyPath = path.join(mediaRoot, `${videoId}-${hash.slice(0, 16)}-proxy.mp4`);
  await writeFile(filePath, 'original media', { flag: 'wx' });
  fixtures.push(filePath);
  await writeFile(proxyPath, bytes, { flag: 'wx' });
  fixtures.push(proxyPath);
  await Video.create({ _id: videoId, userId: owner._id, title: 'Fixture', sourceType: 'upload',
    filePath, proxyPath, ingest: { proxyHash: hash } });
  const auth = async (user) => ({ Authorization: `Bearer ${(await issueSession(user)).accessToken}` });
  const scope = { _id: videoId, userId: owner._id };
  return { ownerId: owner._id, strangerId: stranger._id, videoId, scope, filePath, proxyPath,
    url: `/api/videos/${videoId}/stream`, own: await auth(owner), foreign: await auth(stranger) };
}

function get(url, auth) {
  return request(app).get(url).set(auth).buffer(true).parse((response, done) => {
    const chunks = [];
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('error', done);
    response.on('end', () => done(null, Buffer.concat(chunks)));
  });
}

test('cancelled range streams leave the listener and authenticated refresh operational', async () => {
  const { url, own, proxyPath, ownerId } = await fixture();
  await writeFile(proxyPath, Buffer.alloc(8 * 1024 * 1024));
  const session = await issueSession(await User.findById(ownerId));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    for (let index = 0; index < 8; index++) {
      const response = await fetch(base + url, { headers: { ...own, Range: 'bytes=' + index + '-' } });
      assert.equal(response.status, 206);
      const reader = response.body.getReader();
      await reader.read();
      await reader.cancel();
    }
    await request(server).get(url).set(own).set('Range', 'bytes=0-1').expect(206);
    await request(server).post('/api/auth/refresh').set('Cookie', 'refreshToken=' + session.refreshToken).expect(200);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('proxy stream hides unavailable and unauthorized videos with the same 404', async () => {
  const { url, own, foreign, scope } = await fixture();
  const unknown = await get(`/api/videos/${new mongoose.Types.ObjectId()}/stream`, own).expect(404);
  for (const headers of [{}, { Authorization: 'Bearer invalid' }, foreign]) {
    const denied = await get(url, headers).expect(404);
    assert.deepEqual(denied.body, unknown.body);
  }
  await Video.updateOne(scope, { $unset: { proxyPath: 1 } });
  assert.deepEqual((await get(url, own).expect(404)).body, unknown.body);
});

test('proxy stream serves full and single byte ranges with correct headers', async () => {
  const { url, own } = await fixture();
  const full = await get(url, own).expect(200).expect('Content-Type', 'video/mp4')
    .expect('Accept-Ranges', 'bytes').expect('Content-Length', '10').expect('Cache-Control', 'private, no-store')
    .expect('Cross-Origin-Resource-Policy', 'cross-origin');
  assert.deepEqual(full.body, bytes);
  for (const [input, start, end] of [['bytes=2-4', 2, 4], ['bytes=8-', 8, 9], ['bytes=-3', 7, 9],
    ['bytes=8-100', 8, 9], ['bytes=-100', 0, 9]]) {
    const partial = await get(url, own).set('Range', input).expect(206)
      .expect('Content-Range', `bytes ${start}-${end}/10`).expect('Content-Length', String(end - start + 1))
      .expect('Cross-Origin-Resource-Policy', 'cross-origin');
    assert.deepEqual(partial.body, bytes.subarray(start, end + 1));
  }
  for (const input of ['bytes=10-', 'bytes=4-2', 'bytes=-0', 'invalid']) {
    await get(url, own).set('Range', input).expect(416).expect('Content-Range', 'bytes */10');
  }
  await request(app).head(url).set(own).expect(200).expect('Content-Length', '10');
});

test('proxy stream rejects original files, traversal, and hard links to the original', async () => {
  const { url, own, scope, filePath, proxyPath } = await fixture();
  for (const bad of [filePath, path.dirname(proxyPath) + path.sep + '..' + path.sep +
    path.basename(path.dirname(proxyPath)) + path.sep + path.basename(proxyPath)]) {
    await Video.updateOne(scope, { $set: { proxyPath: bad } });
    await get(url, own).expect(404);
  }
  await Video.updateOne(scope, { $set: { proxyPath } });
  await unlink(proxyPath);
  await link(filePath, proxyPath);
  await get(url, own).expect(404);
});

test('proxy stream rejects a symbolic link escaping storage', async () => {
  const { url, own, proxyPath } = await fixture();
  const directory = await mkdtemp(path.join(tmpdir(), 'clipforge-stream-'));
  const outside = path.join(directory, 'outside.mp4');
  let junction = false;
  try {
    await writeFile(outside, bytes, { flag: 'wx' });
    await unlink(proxyPath);
    try { await symlink(outside, proxyPath, 'file'); }
    catch (error) {
      if (process.platform !== 'win32' || !['EACCES', 'EPERM'].includes(error.code)) throw error;
      await symlink(directory, proxyPath, 'junction');
      junction = true;
    }
    assert.ok((await lstat(proxyPath)).isSymbolicLink());
    await get(url, own).expect(404);
  } finally {
    if (junction) await rmdir(proxyPath);
    else await existsThenRemove(proxyPath);
    await unlink(outside);
    await rmdir(directory);
  }
});

test('scoped playback tickets support repeated Range requests, chunked >4MiB streaming, renewal, revocation, sessionVersion, and deletion fencing', async () => {
  const f1 = await fixture();
  const f2 = await fixture();

  // Large 5 MiB proxy for open-ended Range cap verification (breaks 4 MiB max open chunk cleanly)
  const bigSize = 5 * 1024 * 1024;
  await writeFile(f1.proxyPath, Buffer.alloc(bigSize, 0x41));

  // Unauthenticated / foreign cannot issue ticket
  await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket`).expect(401);
  await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket`).set(f1.foreign).expect(404);

  // Issue scoped ticket
  const issuedRes = await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket`).set(f1.own).expect(200);
  const { ticket, expiresIn } = issuedRes.body;
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(expiresIn, PLAYBACK_TICKET_TTL_SECONDS);
  assert.match(issuedRes.headers['cache-control'], /no-store/);
  assert.equal(issuedRes.headers['referrer-policy'], 'no-referrer');

  // Repeated Range requests succeed without consuming single-use ticket
  const chunk1 = await get(`${f1.url}?ticket=${ticket}`, {}).set('Range', 'bytes=0-15').expect(206);
  assert.equal(chunk1.headers['content-range'], `bytes 0-15/${bigSize}`);
  assert.equal(chunk1.headers['referrer-policy'], 'no-referrer');
  assert.equal(chunk1.body.length, 16);

  const chunk2 = await get(`${f1.url}?ticket=${ticket}`, {}).set('Range', 'bytes=1048576-1048591').expect(206);
  assert.equal(chunk2.headers['content-range'], `bytes 1048576-1048591/${bigSize}`);
  assert.equal(chunk2.body.length, 16);

  // Open-ended Range on large proxy caps single chunk at 4 MiB cleanly
  const openEnded = await get(`${f1.url}?ticket=${ticket}`, {}).set('Range', 'bytes=0-').expect(206);
  assert.equal(openEnded.headers['content-range'], `bytes 0-${4 * 1024 * 1024 - 1}/${bigSize}`);
  assert.equal(openEnded.body.length, 4 * 1024 * 1024);

  // Unsatisfiable range -> 416
  await get(`${f1.url}?ticket=${ticket}`, {}).set('Range', `bytes=${bigSize}-`).expect(416);

  // Wrong-video binding rejected with 404
  await get(`${f2.url}?ticket=${ticket}`, {}).set('Range', 'bytes=0-3').expect(404);

  // Renewal works for owner, fails for foreign/wrong-video
  await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket/renew`).set(f1.foreign).send({ ticket }).expect(404);
  await request(app).post(`/api/videos/${f2.scope._id}/stream-ticket/renew`).set(f1.own).send({ ticket }).expect(404);
  const renewed = await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket/renew`).set(f1.own).send({ ticket }).expect(200);
  assert.equal(renewed.body.renewed, true);

  // Revocation invalidates subsequent Range requests immediately
  await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket/revoke`).set(f1.own).send({ ticket }).expect(204);
  await get(`${f1.url}?ticket=${ticket}`, {}).set('Range', 'bytes=0-3').expect(404);

  // Expired ticket rejected cleanly
  const { sid } = await verifyAccessToken(f1.own.Authorization.slice(7));
  const shortLived = await issuePlaybackTicket(f1.ownerId, f1.scope._id, 0, { ttlSeconds: 1, sessionId: sid });
  await new Promise((resolve) => setTimeout(resolve, 1150));
  await get(`${f1.url}?ticket=${shortLived.ticket}`, {}).set('Range', 'bytes=0-3').expect(404);
  await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket/renew`).set(f1.own).send({ ticket: shortLived.ticket }).expect(401);

  // SessionVersion bump (logout-all) invalidates existing ticket immediately
  const active = (await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket`).set(f1.own).expect(200)).body.ticket;
  await User.updateOne({ _id: f1.ownerId }, { $inc: { sessionVersion: 1 } });
  await get(`${f1.url}?ticket=${active}`, {}).set('Range', 'bytes=0-3').expect(404);

  // Account deletion / Video deletion journal blocks playback & issuance cleanly
  await User.updateOne({ _id: f1.ownerId }, { $set: { sessionVersion: 0 } });
  const freshTicket = (await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket`).set(f1.own).expect(200)).body.ticket;
  await VideoDeletionJournal.create({
    userId: f1.ownerId,
    videoId: f1.scope._id,
    operationId: randomUUID(),
    videoSnapshot: {},
    stage: 'prepared',
  });
  await get(`${f1.url}?ticket=${freshTicket}`, {}).set('Range', 'bytes=0-3').expect(404);
  await request(app).post(`/api/videos/${f1.scope._id}/stream-ticket`).set(f1.own).expect(409);

  await VideoDeletionJournal.deleteMany({ userId: f1.ownerId, videoId: f1.scope._id });
  await User.updateOne({ _id: f1.ownerId }, { $set: { deletionState: 'deleting' } });
  await get(`${f1.url}?ticket=${freshTicket}`, {}).set('Range', 'bytes=0-3').expect(404);
});

test('same-owner sessions cannot renew or revoke each other’s tickets and single-device logout blocks streaming', async () => {
  const f = await fixture();
  const other = await issueSession(await User.findById(f.ownerId));
  const endpoint = f.url.replace(/stream$/, 'stream-ticket');
  const headers = { Authorization: 'Bearer ' + other.accessToken };
  const { ticket } = (await request(app).post(endpoint).set(headers).expect(200)).body;
  await request(app).post(endpoint+'/renew').set(f.own).send({ ticket }).expect(401);
  await request(app).post(endpoint+'/revoke').set(f.own).send({ ticket }).expect(204);
  await get(f.url+'?ticket='+ticket, {}).expect(200);
  await logout(other.refreshToken);
  await get(f.url+'?ticket='+ticket, {}).expect(404);
  await request(app).post(endpoint).set(headers).expect(401);
  await request(app).post(endpoint).set(f.own).expect(200);
});

test('streamVideoProxy closes file handles cleanly when response disconnects before or during pipeline', async () => {
  const { streamVideoProxy } = await import('../src/modules/videos/videos.stream.js');
  const { proxyPath, scope } = await fixture();
  await writeFile(proxyPath, Buffer.alloc(1024, 0x33));
  const resource = await Video.findById(scope._id).lean();
  const mkRes = (props = {}) => ({
    locals: { resource },
    headersSent: false,
    destroyed: false,
    closed: false,
    writableEnded: false,
    socket: { destroyed: false },
    set() { return this; },
    status() { return this; },
    end() { this.writableEnded = true; return this; },
    ...props,
  });

  // 1. Response already destroyed prior to pipeline -> returns without piping or throwing
  await streamVideoProxy(
    { method: 'GET', get: () => undefined, aborted: false, destroyed: false },
    mkRes({ destroyed: true }),
  );

  // 2. Request aborted prior to pipeline -> returns cleanly without throwing ERR_STREAM_UNABLE_TO_PIPE
  await streamVideoProxy(
    { method: 'GET', get: () => undefined, aborted: true, destroyed: true },
    mkRes(),
  );
});
