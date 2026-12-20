import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import express from 'express';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || randomBytes(32).toString('hex');

const { createRateLimiter, resolveRateLimitKey } = await import('../src/middleware/rateLimit.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');

function mockResponse() {
  const res = new EventEmitter();
  res.headers = new Map();
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res.writableFinished = false;
  res.destroyed = false;
  res.setHeader = (name, val) => { res.headers.set(name.toLowerCase(), val); };
  res.getHeader = (name) => res.headers.get(name.toLowerCase());
  res.append = (name, val) => {
    const key = name.toLowerCase();
    const prev = res.headers.get(key);
    res.headers.set(key, prev ? `${prev}, ${val}` : val);
  };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; res.headersSent = true; res.writableEnded = true; res.writableFinished = true; return res; };
  res.send = (body) => { res.body = body; res.headersSent = true; res.writableEnded = true; res.writableFinished = true; return res; };
  res.end = () => { res.writableEnded = true; res.writableFinished = true; return res; };
  res.destroy = () => { res.destroyed = true; res.emit('close'); return res; };
  return res;
}

test('rateLimit handles prematurely disconnected requests without ERL errors or quota consumption', async () => {
  const middleware = createRateLimiter({
    windowMs: 60_000,
    limit: 2,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyMode: 'user-or-ip',
  });

  const consoleErrors = [];
  const origError = console.error;
  console.error = (...args) => consoleErrors.push(args.map(String).join(' '));
  try {
    let nextCalled = 0;
    const req = {
      ip: undefined,
      destroyed: true,
      aborted: false,
      socket: { destroyed: true },
      headers: {},
      originalUrl: '/api/social/posts',
      app: { get: () => false },
    };
    const res = mockResponse();

    await middleware(req, res, () => { nextCalled += 1; });

    assert.equal(nextCalled, 0);
    assert.equal(res.destroyed, true);
    assert.equal(consoleErrors.length, 0, `Unexpected errors: ${consoleErrors.join('; ')}`);

    // Healthy request still has full quota remaining (including async POST body where req.destroyed=true && req.complete=true)
    const app = express();
    app.use(express.json());
    app.use(async (_req, _res, next) => { await new Promise((r) => setTimeout(r, 15)); next(); });
    app.post('/ping', middleware, (_req, res2) => res2.json({ ok: true }));
    app.use(errorHandler);
    const okRes = await request(app).post('/ping').send({ hello: 'world' }).expect(200);
    assert.equal(okRes.body.ok, true);
    assert.match(okRes.headers.ratelimit || '', /r=1/);
    assert.match(okRes.headers['ratelimit-policy'] || '', /pk=:/);
  } finally {
    console.error = origError;
  }
});

test('rateLimit fails closed on missing identity and never trusts spoofing headers or shares anonymous key', async () => {
  const middleware = createRateLimiter({
    windowMs: 60_000,
    limit: 1,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyMode: 'user-or-ip',
  });

  const missingReq = {
    ip: undefined,
    destroyed: false,
    aborted: false,
    socket: { destroyed: false },
    headers: {
      'x-forwarded-for': '203.0.113.99',
      forwarded: 'for=203.0.113.99',
    },
    originalUrl: '/api/social/callback/youtube',
    app: { get: () => false },
  };
  const missingRes = mockResponse();
  let capturedErr = null;
  await middleware(missingReq, missingRes, (err) => { capturedErr = err; });
  assert.equal(capturedErr?.status, 400);
  assert.equal(capturedErr?.code, 'CLIENT_IDENTITY_UNAVAILABLE');
  assert.equal(resolveRateLimitKey(missingReq), null);

  // User mode rejects unauthenticated request even with IP present
  assert.equal(resolveRateLimitKey({ ip: '127.0.0.1' }, { keyMode: 'user' }), null);
  assert.equal(resolveRateLimitKey({ ip: '127.0.0.1', user: { _id: '507f1f77bcf86cd799439011' } }, { keyMode: 'user' }), 'user:507f1f77bcf86cd799439011');
});

test('rateLimit isolates authenticated users on shared IP and enforces limits with draft-8 headers', async () => {
  let currentUser = { _id: '507f1f77bcf86cd799439011' };
  const middleware = createRateLimiter({
    windowMs: 60_000,
    limit: 2,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyMode: 'user-or-ip',
  });

  const app = express();
  app.use((req, _res, next) => { req.user = currentUser; next(); });
  app.get('/limited', middleware, (_req, res) => res.json({ ok: true }));
  app.use(errorHandler);

  await request(app).get('/limited').expect(200);
  await request(app).get('/limited').expect(200);
  const blocked = await request(app).get('/limited').expect(429);
  assert.match(blocked.headers.ratelimit || '', /r=0/);

  // Different authenticated user on same loopback IP gets independent bucket
  currentUser = { _id: '507f1f77bcf86cd799439022' };
  const otherUserRes = await request(app).get('/limited').expect(200);
  assert.match(otherUserRes.headers.ratelimit || '', /r=1/);
});
