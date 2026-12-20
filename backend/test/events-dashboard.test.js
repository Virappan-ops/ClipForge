import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import mongoose from 'mongoose';
import { createClient } from 'redis';
import request from 'supertest';

const databaseName = `clipforge_t05_test_${randomUUID().replaceAll('-', '')}`;
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = `mongodb://127.0.0.1:27017/${databaseName}`;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');

const { app } = await import('../src/app.js');
const { env } = await import('../src/config/env.js');
const { Video, IngestOutbox } = await import('../src/models/media.js');
const { Job } = await import('../src/models/operations.js');
const { User } = await import('../src/models/user.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { closeEventTicketStore } = await import('../src/modules/events/events.tickets.js');

after(async () => { await closeEventTicketStore(); });

function auth(token) { return { Authorization: `Bearer ${token}` }; }
function ticketKey(ticket) {
  return `sse-ticket:${createHash('sha256').update(ticket).digest('hex')}`;
}

async function firstEvent(ticket, editId, eventName = 'jobs') {
  const server = app.listen(0);
  const controller = new AbortController();
  try {
    const url = new URL('/api/events', 'http://127.0.0.1:'+server.address().port);
    url.searchParams.set('ticket', ticket);
    if (editId) url.searchParams.set('editId', editId);
    const response = await fetch(url,
      { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const reader = response.body.getReader();
    const { value } = await reader.read();
    const body = new TextDecoder().decode(value);
    assert.ok(body.startsWith('event: '+eventName+'\n'));
    return JSON.parse(body.split('data: ')[1].split('\n')[0]);
  } finally {
    controller.abort();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('dashboard summary, activity and SSE are isolated by userId', async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  try {
    const [a, b] = await User.create([
      { email: 't05-a@example.test', name: 'A', passwordHash: 'test-only' },
      { email: 't05-b@example.test', name: 'B', passwordHash: 'test-only' },
    ]);
    const video = await Video.create({ userId: a._id, title: 'Owner A', sourceType: 'upload' });
    const outbox = await IngestOutbox.create({ userId: a._id, videoId: video._id,
      generationId: randomUUID(), steps: { probe: 'queued', thumbnail: 'pending',
        proxy: 'pending', audio: 'pending' } });
    await Job.create({ userId: a._id, queue: 'ingest', type: 'probe', outboxId: outbox._id,
      refType: 'Video', refId: video._id, state: 'queued', progress: 0 });
    const tokenA = await signAccessToken(String(a._id));
    const tokenB = await signAccessToken(String(b._id));
    const summaryB = await request(app).get('/api/dashboard/summary').set(auth(tokenB)).expect(200);
    assert.equal(summaryB.body.totals.videos, 0);
    assert.deepEqual(summaryB.body.recentProjects, []);
    assert.deepEqual(summaryB.body.queue, []);
    assert.deepEqual(summaryB.body.totals.shorts, { status: 'unavailable' });
    const activityB = await request(app).get('/api/dashboard/activity').set(auth(tokenB)).expect(200);
    assert.deepEqual(activityB.body.activity, []);
    const issuedB = await request(app).post('/api/events/ticket').set(auth(tokenB)).expect(200);
    assert.match(issuedB.headers['cache-control'], /no-store/);
    assert.deepEqual(await firstEvent(issuedB.body.ticket), []);
    const summaryA = await request(app).get('/api/dashboard/summary').set(auth(tokenA)).expect(200);
    assert.equal(summaryA.body.totals.videos, 1);
    assert.equal(summaryA.body.queue.length, 4);
    const activityA = await request(app).get('/api/dashboard/activity').set(auth(tokenA)).expect(200);
    assert.ok(activityA.body.activity.length > 0);
  } finally {
    if (mongoose.connection.name === databaseName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('authoritative outbox reconciles missing and stale Job progress', async (t) => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  try {
    const [a, b] = await User.create([
      { email: 't05-progress-a@example.test', name: 'A', passwordHash: 'test-only' },
      { email: 't05-progress-b@example.test', name: 'B', passwordHash: 'test-only' },
    ]);
    const video = await Video.create({ userId: a._id, title: 'Pending video', sourceType: 'upload' });
    const outbox = await IngestOutbox.create({ userId: a._id, videoId: video._id,
      generationId: randomUUID(), steps: { probe: 'pending', thumbnail: 'pending',
        proxy: 'pending', audio: 'pending' } });
    const tokenA = await signAccessToken(String(a._id));
    const tokenB = await signAccessToken(String(b._id));
    async function summary() {
      const response = await request(app).get('/api/dashboard/summary').set(auth(tokenA)).expect(200);
      return response.body.queue.find((item) => item.outboxId === String(outbox._id)
        && item.type === 'probe');
    }
    async function event() {
      const issued = await request(app).post('/api/events/ticket').set(auth(tokenA)).expect(200);
      const rows = await firstEvent(issued.body.ticket);
      return rows.find((item) => item.outboxId === String(outbox._id) && item.type === 'probe');
    }
    await t.test('pending outbox with zero Job rows shows percentage unavailable', async () => {
      assert.equal(await Job.countDocuments({ userId: a._id }), 0);
      const row = await summary();
      assert.equal(row.state, 'pending');
      assert.equal(row.progress, null);
      assert.equal(row.percentageAvailable, false);
      assert.equal((await event()).state, 'pending');
    });
    await t.test('queued outbox with zero Job rows appears in summary and SSE', async () => {
      await IngestOutbox.updateOne({ _id: outbox._id, userId: a._id },
        { $set: { 'steps.probe': 'queued' } });
      const row = await summary();
      assert.equal(row.state, 'queued');
      assert.equal(row.progress, null);
      assert.equal((await event()).percentageAvailable, false);
    });
    await t.test('completed outbox overrides stale queued Job', async () => {
      await Job.create({ userId: a._id, queue: 'ingest', type: 'probe', outboxId: outbox._id,
        refType: 'Video', refId: video._id, state: 'queued', progress: 0 });
      await IngestOutbox.updateOne({ _id: outbox._id, userId: a._id },
        { $set: { 'steps.probe': 'completed' } });
      const row = await summary();
      assert.equal(row.state, 'completed');
      assert.equal(row.progress, null);
      assert.equal(row.percentageAvailable, false);
      assert.equal((await event()).state, 'completed');
      const activity = await request(app).get('/api/dashboard/activity').set(auth(tokenA)).expect(200);
      assert.equal(activity.body.activity.find((item) => item.type === 'probe').state, 'completed');
    });
    await t.test('processing Job is valid while outbox remains queued', async () => {
      await IngestOutbox.updateOne({ _id: outbox._id, userId: a._id },
        { $set: { 'steps.probe': 'queued' } });
      await Job.updateOne({ userId: a._id, outboxId: outbox._id, type: 'probe' },
        { $set: { state: 'processing', progress: 25 } });
      const row = await summary();
      assert.equal(row.state, 'processing');
      assert.equal(row.progress, 25);
      assert.equal(row.percentageAvailable, true);
      assert.equal((await event()).progress, 25);
    });
    await t.test('another user sees no outbox or Job progress', async () => {
      const summaryB = await request(app).get('/api/dashboard/summary').set(auth(tokenB)).expect(200);
      const activityB = await request(app).get('/api/dashboard/activity').set(auth(tokenB)).expect(200);
      const ticketB = await request(app).post('/api/events/ticket').set(auth(tokenB)).expect(200);
      assert.deepEqual(summaryB.body.queue, []);
      assert.deepEqual(activityB.body.activity, []);
      assert.deepEqual(await firstEvent(ticketB.body.ticket), []);
    });
  } finally {
    if (mongoose.connection.name === databaseName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('render SSE exposes progress only for the ticket owner and requested Edit', async () => {
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const { Short } = await import('../src/models/shorts.js');
    const [a,b] = await User.create(['a','b'].map(name => ({ name, email:name+'@render.test', passwordHash:'test' })));
    const editId = new mongoose.Types.ObjectId();
    await Short.create({ userId:a._id, editId, videoId:new mongoose.Types.ObjectId(), status:'rendering',
      renderRevision:4, delivery:1, attempt:1, renderPercent:42 });
    async function ticket(user) {
      return (await request(app).post('/api/events/ticket').set(auth(await signAccessToken(user.id))).expect(200)).body.ticket;
    }
    const row = await firstEvent(await ticket(a),editId,'render');
    assert.deepEqual([row.editId,row.renderRevision,row.percent],[String(editId),4,42]);
    assert.deepEqual(await firstEvent(await ticket(b),editId,'unavailable'),{});
  } finally {
    if (mongoose.connection.name === databaseName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('SSE tickets are hashed, owner-bound, single-use and expire', async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  const redis = createClient({ url: env.redisUrl });
  try {
    const user = await User.create({ email: 't05-ticket@example.test',
      name: 'Ticket owner', passwordHash: 'test-only' });
    const token = await signAccessToken(String(user._id));
    const issued = await request(app).post('/api/events/ticket').set(auth(token)).expect(200);
    await redis.connect();
    assert.deepEqual(JSON.parse(await redis.get(ticketKey(issued.body.ticket))), {
      userId: String(user._id),
      sessionVersion: 0,
    });
    assert.equal(await redis.get(`sse-ticket:${issued.body.ticket}`), null);
    const ttl = await redis.ttl(ticketKey(issued.body.ticket));
    assert.ok(ttl > 0 && ttl <= 60);
    assert.deepEqual(await firstEvent(issued.body.ticket), []);
    await request(app).get(`/api/events?ticket=${issued.body.ticket}`).expect(401);
    const expiring = await request(app).post('/api/events/ticket').set(auth(token)).expect(200);
    await redis.pExpire(ticketKey(expiring.body.ticket), 1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await request(app).get(`/api/events?ticket=${expiring.body.ticket}`).expect(401);
  } finally {
    if (redis.isOpen) await redis.quit();
    if (mongoose.connection.name === databaseName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
