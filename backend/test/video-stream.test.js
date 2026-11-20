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
const { User } = await import('../src/models/user.js');
const { Video } = await import('../src/models/media.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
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
  } finally { await mongoose.disconnect(); }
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
  const auth = async (id) => ({ Authorization: `Bearer ${await signAccessToken(id)}` });
  return { scope: { _id: videoId, userId: owner._id }, filePath, proxyPath,
    url: `/api/videos/${videoId}/stream`, own: await auth(owner._id), foreign: await auth(stranger._id) };
}

function get(url, auth) {
  return request(app).get(url).set(auth).buffer(true).parse((response, done) => {
    const chunks = [];
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('error', done);
    response.on('end', () => done(null, Buffer.concat(chunks)));
  });
}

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
    .expect('Accept-Ranges', 'bytes').expect('Content-Length', '10').expect('Cache-Control', 'private, no-store');
  assert.deepEqual(full.body, bytes);
  for (const [input, start, end] of [['bytes=2-4', 2, 4], ['bytes=8-', 8, 9], ['bytes=-3', 7, 9],
    ['bytes=8-100', 8, 9], ['bytes=-100', 0, 9]]) {
    const partial = await get(url, own).set('Range', input).expect(206)
      .expect('Content-Range', `bytes ${start}-${end}/10`).expect('Content-Length', String(end - start + 1));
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
