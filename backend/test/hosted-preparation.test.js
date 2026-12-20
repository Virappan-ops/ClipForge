import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import request from 'supertest';
import { storageLocations } from '../src/config/storage.js';
import { validateProductionSettings } from '../src/config/production.js';
import { createMediaScratch } from '../src/services/mediaScratch.js';
import { copyExport } from '../src/modules/shorts/exportCopy.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { spawnSync } from 'node:child_process';
import { normalizeAvatar } from '../src/modules/auth/avatar.js';
import { access } from 'node:fs/promises';

test('hosted scratch is explicit, contained, revalidated and rejects redirected ancestors; local scratch remains local', async () => {
  const temp = await mkdtemp(path.join(await realpath(os.tmpdir()), 'cf-hosted-scratch-'));
  const root = path.join(temp, 'media'), scratch = path.join(root, 'scratch'), outside = path.join(temp, 'outside');
  await mkdir(scratch, { recursive: true }); await mkdir(outside); await mkdir(path.join(root, 'uploads'));
  try {
    assert.equal(storageLocations(root, null, { hosted: true, scratch }).scratch, scratch);
    for (const value of [undefined, 'relative', root, outside, path.join(root, 'uploads'), path.join(root, 'UPLOADS'), path.join(root, 'x', '..', 'scratch') + path.sep + '..']) {
      assert.throws(() => storageLocations(root, null, { hosted: true, scratch: value }));
    }
    assert.throws(() => storageLocations(undefined, null, { hosted: true, scratch }));
    assert.throws(() => storageLocations(root, outside, { hosted: true, scratch }));
    const alias = path.join(root, 'redirect');
    await symlink(outside, alias, 'junction');
    await assert.rejects(createMediaScratch('clipforge-brand-', { hosted: true, root, scratch: alias }));
    const directory = await createMediaScratch('clipforge-brand-', { hosted: true, root, scratch });
    assert.equal(path.dirname(directory), scratch);
    await writeFile(path.join(directory, 'input'), 'synthetic');
    await rm(directory, { recursive: true });
    await assert.rejects(createMediaScratch('../escape-', { hosted: true, root, scratch }));
    // A replacement after startup must not become a scratch escape.
    await rm(scratch, { recursive: true }); await symlink(outside, scratch, 'junction');
    await assert.rejects(createMediaScratch('clipforge-avatar-', { hosted: true, root, scratch }));
    assert.deepEqual(await readdir(outside), []);
    const local = await createMediaScratch('clipforge-local-', { hosted: false });
    try { assert.equal(path.dirname(await realpath(local)), await realpath(os.tmpdir())); }
    finally { await rm(local, { recursive: true }); }
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('independent export partial ENOSPC is removed, existing copies survive, and hosted writes are disabled', async () => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'cf-export-enospc-'));
  const source = path.join(root, 'source.mp4'), destination = path.join(root, 'exports');
  const short = { userId: 'a'.repeat(24), _id: 'b'.repeat(24), delivery: 1 };
  await mkdir(destination); await writeFile(source, 'synthetic source');
  try {
    await assert.rejects(copyExport(source, short, destination, { copy: async (_source, target) => {
      await writeFile(target, 'partial'); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    } }), { code: 'ENOSPC' });
    assert.deepEqual(await readdir(path.join(destination, short.userId)), []);
    const name = await copyExport(source, short, destination);
    await assert.rejects(copyExport(source, short, destination), { code: 'EXPORT_EXISTS' });
    assert.equal(await readFile(path.join(destination, short.userId, name), 'utf8'), 'synthetic source');
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try { await assert.rejects(copyExport(source, short, destination), { code: 'EXPORT_DISABLED' }); }
    finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
    assert.deepEqual(await readdir(path.join(destination, short.userId)), [name]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('disk-full HTTP errors are actionable 507 responses without paths or internal details', async () => {
  const app = express();
  app.get('/:code', (req, _res, next) => next(Object.assign(new Error('private-path'), { code: req.params.code })));
  app.use(errorHandler);
  for (const code of ['ENOSPC', 'EDQUOT']) {
    const response = await request(app).get('/' + code).expect(507);
    assert.equal(response.body.error.code, 'INSUFFICIENT_STORAGE');
    assert.equal(JSON.stringify(response.body).includes('private-path'), false);
  }
});

test('avatar scratch ENOSPC is preserved as a storage failure and its temporary directory is cleaned', async () => {
  let directory;
  await assert.rejects(normalizeAvatar(Buffer.from('ffd8ff00', 'hex'), { write: async file => {
    directory = path.dirname(file);
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  } }), { code: 'ENOSPC' });
  await assert.rejects(access(directory), { code: 'ENOENT' });
});

const configuration = () => ({ NODE_ENV: 'production', FRONTEND_ORIGIN: 'https://app.example.test',
  API_PUBLIC_ORIGIN: 'https://api.example.test', MONGO_URI: 'mongodb://127.0.0.1/test', REDIS_URL: 'redis://127.0.0.1:6379',
  AI_ENGINE_URL: 'http://127.0.0.1:8000', MEDIA_ROOT: '/configured/media', MEDIA_SCRATCH_ROOT: '/configured/media/scratch',
  JWT_ACCESS_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32), ALLOW_URL_DOWNLOAD: 'false' });

test('production validates mandatory settings without requiring disabled feature credentials or contacting providers', () => {
  const input = configuration();
  assert.deepEqual(validateProductionSettings(input), ['YouTube OAuth/publishing', 'Google Sign-In', 'SMTP-dependent OTP/registration/recovery']);
  for (const name of ['FRONTEND_ORIGIN', 'API_PUBLIC_ORIGIN', 'MONGO_URI', 'REDIS_URL', 'AI_ENGINE_URL', 'MEDIA_ROOT', 'MEDIA_SCRATCH_ROOT', 'JWT_ACCESS_SECRET']) {
    assert.throws(() => validateProductionSettings({ ...input, [name]: '' }), new RegExp(name));
  }
  for (const patch of [{ API_PUBLIC_ORIGIN: 'http://api.example.test' }, { FRONTEND_ORIGIN: 'https://secret@site.test' },
    { ENROLLMENT_MODE: 'open' }, { ENROLLMENT_EMAILS: '*@example.test' }, { ALLOW_URL_DOWNLOAD: 'true' },
    { MAX_SOURCE_DURATION_SECONDS: '0' }, { MIN_MEDIA_FREE_MB: '-1' }, { TRUST_PROXY: 'true' }, { TRUST_PROXY: '0.0.0.0/0' },
    { REDIS_URL: 'redis://127.0.0.1:6379/1' }, { AI_ENGINE_URL: 'http://secret@127.0.0.1:8000' },
    { JWT_REFRESH_SECRET: input.JWT_ACCESS_SECRET }]) assert.throws(() => validateProductionSettings({ ...input, ...patch }));
  assert.deepEqual(validateProductionSettings({ NODE_ENV: 'development' }), []);
});

test('enabled optional feature configuration fails clearly when partial or unsafe', () => {
  const input = configuration();
  for (const patch of [{ GOOGLE_CLIENT_ID: 'configured' }, { SMTP_HOST: 'mail.example.test' },
    { GOOGLE_LOGIN_CLIENT_ID: 'one', VITE_GOOGLE_LOGIN_CLIENT_ID: 'two' }]) {
    assert.throws(() => validateProductionSettings({ ...input, ...patch }));
  }
  const social = { GOOGLE_CLIENT_ID: 'configured', GOOGLE_CLIENT_SECRET: 'fixture',
    GOOGLE_REDIRECT_URI: 'https://api.example.test/api/social/callback/youtube', TOKEN_ENC_KEY: randomBytes(32).toString('base64') };
  assert.doesNotThrow(() => validateProductionSettings({ ...input, ...social }));
  for (const patch of [{ GOOGLE_REDIRECT_URI: 'https://other.example.test/api/social/callback/youtube' },
    { GOOGLE_REDIRECT_URI: social.GOOGLE_REDIRECT_URI + '?unsafe=1' }, { TOKEN_ENC_KEY: 'invalid' }]) {
    assert.throws(() => validateProductionSettings({ ...input, ...social, ...patch }));
  }
});

test('required dependency startup is bounded when the controlled Redis endpoint cannot become ready', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import net from 'node:net'; import mongoose from 'mongoose';
    const sockets=new Set();
    const server=net.createServer(socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.destroy();});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    process.env.REDIS_URL='redis://127.0.0.1:'+server.address().port;
    process.env.NODE_ENV='test';
    mongoose.connect=()=>new Promise(()=>{});
    const {connectDependencies,closeDependencies}=await import('./backend/src/services/dependencies.js');
    try { await assert.rejects(connectDependencies({required:true,timeoutMs:80}),/startup connectivity timed out/); }
    finally { await closeDependencies();for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve)); }
  `], { cwd: new URL('../../', import.meta.url), env: { ...process.env, NODE_ENV: 'test',
    JWT_ACCESS_SECRET: 'a'.repeat(32), JWT_REFRESH_SECRET: 'b'.repeat(32) }, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
});
