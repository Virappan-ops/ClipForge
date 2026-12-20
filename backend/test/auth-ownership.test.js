import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

const databaseName = `clipforge_t02_test_${randomUUID().replaceAll('-', '')}`;
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = `mongodb://127.0.0.1:27017/${databaseName}`;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');

const { app } = await import('../src/app.js');
const { requireAuth } = await import('../src/middleware/requireAuth.js');
const { requireOwned } = await import('../src/middleware/requireOwned.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { User } = await import('../src/models/user.js');
const { Video } = await import('../src/models/media.js');
const { Short } = await import('../src/models/shorts.js');
const { ThumbnailTemplate } = await import('../src/models/brand.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');

const resources = express();
resources.get('/videos/:id', requireAuth, requireOwned(Video), (req, res) => {
  res.json({ id: String(res.locals.resource._id), title: res.locals.resource.title });
});
resources.get('/shorts/:id', requireAuth, requireOwned(Short), (req, res) => {
  res.json({ id: String(res.locals.resource._id), title: res.locals.resource.title });
});
resources.use(errorHandler);

function cookie(response) {
  return response.headers['set-cookie'][0].split(';')[0];
}

test('auth and ownership isolate two users', async t => {
  const { mail } = await import('../src/modules/auth/mail.js');
  const { closeEventTicketStore } = await import('../src/modules/events/events.tickets.js');
  t.after(closeEventTicketStore);
  const codes = new Map();
  t.mock.method(mail,'sendCode',async (email,_purpose,code) => { codes.set(email,code); });
  async function verified(person) {
    const start = await request(app).post('/api/auth/register').send(person).expect(202);
    assert.equal(start.body.accessToken,undefined);
    assert.equal(await User.exists({email:person.email}),null);
    return request(app).post('/api/auth/register/verify').send({...person,code:codes.get(person.email)}).expect(201);
  }
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  try {
    assert.equal(mongoose.connection.name, databaseName);
    await User.init();

    const personA = {
      email: 'a@example.test',
      password: 'CorrectHorse1!',
      name: 'Person A',
    };

    const personB = {
      email: 'b@example.test',
      password: 'CorrectHorse2!',
      name: 'Person B',
    };

    const a = await verified(personA);
    const b = await verified(personB);

    // System templates can exist without an owner.
    const systemTemplate = await ThumbnailTemplate.create({
      system: true,
      name: 'Default System Template',
    });

    assert.equal(systemTemplate.userId, undefined);
    assert.equal(systemTemplate.system, true);

    // Custom templates must have an owner.
    await assert.rejects(
      ThumbnailTemplate.create({
        name: 'Invalid Custom Template',
      }),
      (error) => error.name === 'ValidationError',
    );

    // Custom templates with an owner should work.
    const customTemplate = await ThumbnailTemplate.create({
      userId: a.body.user.id,
      name: 'User Custom Template',
    });

    assert.equal(String(customTemplate.userId), a.body.user.id);
    assert.equal(customTemplate.system, false);

    assert.notEqual(a.body.user.id, b.body.user.id);
    assert.equal(a.body.user.role, 'user');
    assert.equal(a.body.user.passwordHash, undefined);
    assert.match(a.headers['set-cookie'][0], /HttpOnly/);
    assert.match(a.headers['set-cookie'][0], /SameSite=Strict/);
    await request(app).post('/api/auth/refresh')
      .set('Origin', 'http://untrusted.invalid')
      .set('Cookie', cookie(a)).expect(403);

    const meB = await request(app).get('/api/auth/me')
      .set('Authorization', `Bearer ${b.body.accessToken}`).expect(200);
    assert.equal(meB.body.user.id, b.body.user.id);
    await request(app).get('/api/auth/me').expect(401);

    const videoA = await Video.create({
      userId: a.body.user.id, title: 'Self-recorded test metadata', sourceType: 'upload',
    });
    const shortA = await Short.create({
      userId: a.body.user.id, videoId: videoA._id, title: 'Test short metadata',
    });
    await request(resources).get(`/videos/${videoA.id}`)
      .set('Authorization', `Bearer ${a.body.accessToken}`).expect(200);
    await request(resources).get(`/shorts/${shortA.id}`)
      .set('Authorization', `Bearer ${a.body.accessToken}`).expect(200);
    const deniedVideo = await request(resources).get(`/videos/${videoA.id}`)
      .set('Authorization', `Bearer ${b.body.accessToken}`).expect(404);
    const deniedShort = await request(resources).get(`/shorts/${shortA.id}`)
      .set('Authorization', `Bearer ${b.body.accessToken}`).expect(404);
    assert.equal(deniedVideo.body.error.code, 'NOT_FOUND');
    assert.equal(deniedShort.body.error.code, 'NOT_FOUND');

    await request(app).post('/api/auth/login')
      .send({ email: personA.email, password: 'wrong-password' }).expect(401);
    const login = await request(app).post('/api/auth/login')
      .send({ email: personA.email, password: personA.password }).expect(200);
    const oldCookie = cookie(login);
    const refreshed = await request(app).post('/api/auth/refresh')
      .set('Cookie', oldCookie).expect(200);
    await request(app).post('/api/auth/refresh').set('Cookie', oldCookie).expect(401);
    await request(app).get('/api/auth/me')
      .set('Authorization', `Bearer ${refreshed.body.accessToken}`).expect(200);
    const newCookie = cookie(refreshed);
    await request(app).post('/api/auth/logout').set('Cookie', newCookie).expect(204);
    await request(app).post('/api/auth/refresh').set('Cookie', newCookie).expect(401);

    const resetEmail={email:personB.email};
    await request(app).post('/api/auth/forgot').send(resetEmail).expect(202);
    const proof=await request(app).post('/api/auth/forgot/verify').send({...resetEmail,code:codes.get(personB.email)}).expect(200);
    const replacement={...resetEmail,grant:proof.body.grant,password:'NewPassphrase123!'};
    await request(app).post('/api/auth/reset').send(replacement).expect(204);
    await request(app).post('/api/auth/reset').send(replacement).expect(400);
    await request(app).get('/api/auth/me').set('Authorization','Bearer '+b.body.accessToken).expect(401);
    await request(app).post('/api/auth/refresh').set('Cookie',cookie(b)).expect(401);
    await request(app).post('/api/auth/login').send({...resetEmail,password:personB.password}).expect(401);
    const settings = await request(app).post('/api/auth/login').send({...resetEmail,password:replacement.password}).expect(200);
    const bearer='Bearer '+settings.body.accessToken;
    const renamed=await request(app).post('/api/auth/account/name').set('Authorization',bearer).send({name:'Updated name'}).expect(200);
    assert.equal(renamed.body.user.name,'Updated name');
    assert.equal(renamed.body.user.authMethod,'password');
    assert.equal(String(renamed.body.user.id),b.body.user.id);
    assert.equal((await User.findById(a.body.user.id)).name,personA.name);
    await request(app).post('/api/auth/account/password').set('Authorization',bearer)
      .send({current:'incorrect',password:'NextPassphrase123'}).expect(400);
    await request(app).post('/api/auth/account/password').set('Authorization',bearer)
      .send({current:replacement.password,password:'NextPassphrase123'}).expect(204);
    await request(app).get('/api/auth/me').set('Authorization',bearer).expect(401);
    await request(app).post('/api/auth/refresh').set('Cookie',cookie(settings)).expect(401);
    await request(app).post('/api/auth/register').send({ ...personA, role: 'admin' }).expect(400);
  } finally {
    if (mongoose.connection.name === databaseName) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
  }
});

test('login rejects passwords longer than 72 UTF-8 bytes', async () => {
  const response = await request(app)
    .post('/api/auth/login')
    .send({
      email: 'someone@example.com',
      password: 'a'.repeat(73),
    })
    .expect(400);

  assert.equal(response.body.error.code, 'VALIDATION_ERROR');
});

test('invalid JWT returns 401', async () => {
  await request(app)
    .get('/api/auth/me')
    .set('Authorization', 'Bearer not-a-real-token')
    .expect(401);
});

test('database failure during auth returns 500, not 401', async () => {
  const originalFindOne = User.findOne;

  User.findOne = () => Promise.reject(
    new Error('Simulated database outage'),
  );

  try {
    const token = await signAccessToken(
      new mongoose.Types.ObjectId().toString(),
    );

    const response = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(500);

    assert.notEqual(response.body.error.code, 'UNAUTHORIZED');
  } finally {
    User.findOne = originalFindOne;
  }
});