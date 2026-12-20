import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

process.env.NODE_ENV='test';
const mongo=new URL(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017');
mongo.pathname='/account_test_'+randomUUID().replaceAll('-','');
process.env.MONGO_URI=mongo.href;
process.env.JWT_ACCESS_SECRET=randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET=randomBytes(32).toString('hex');

test('account controls protect avatar files, sessions and recovery mail',async t=>{
  const {authRouter}=await import('../src/modules/auth/auth.routes.js');
  const {issueSession}=await import('../src/modules/auth/auth.service.js');
  const {avatarRoutes}=await import('../src/modules/auth/avatar.js');
  const {requireAuth}=await import('../src/middleware/requireAuth.js');
  const {errorHandler}=await import('../src/middleware/errorHandler.js');
  const {User}=await import('../src/models/user.js');
  const {mail}=await import('../src/modules/auth/mail.js');
  const {closeEventTicketStore}=await import('../src/modules/events/events.tickets.js');
  await mongoose.connect(mongo.href,{serverSelectionTimeoutMS:5000});
  const root=await mkdtemp(path.join(tmpdir(),'cf-avatar-test-'));
  t.after(async()=>{await closeEventTicketStore(); await mongoose.connection.dropDatabase(); await mongoose.disconnect(); await rm(root,{recursive:true,force:true})});
  const app=express();
  const {default:cookieParser}=await import('cookie-parser');
  app.use(express.json(),cookieParser());
  app.use('/picture',requireAuth,avatarRoutes(root));
  app.use('/auth',authRouter);
  app.use(errorHandler);
  const googlePicture='https://lh3.googleusercontent.com/old';
  const first=await User.create({email:'first@example.test',name:'First',passwordHash:'unused'});
  const second=await User.create({email:'second@example.test',name:'Second',googleSubject:'example',avatarUrl:googlePicture});
  const [a,a2,b]=await Promise.all([issueSession(first),issueSession(first),issueSession(second)]);
  const bearer=session=>'Bearer '+session.accessToken;
  const file=(codec,size='32x32')=>execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=red:s='+size,
    '-frames:v','1','-threads','1','-c:v',codec,'-f','image2pipe','pipe:1'],{windowsHide:true});
  const send=(bytes,mime='image/png')=>request(app).post('/picture/avatar').set('Authorization',bearer(b))
    .attach('avatar',bytes,{filename:'avatar.image',contentType:mime});

  const initial=(await send(file('png'),'text/plain').expect(200)).body.user;
  assert.equal(initial.avatarUrl,googlePicture);
  const read=(key,session=b)=>request(app).get('/picture/avatar/'+key).set('Authorization',bearer(session));
  await read(initial.customAvatar,a).expect(404);
  await read(initial.customAvatar).expect(200).expect('Content-Type',/image\/png/);
  await send(Buffer.from('<svg/>')).expect(422);
  await send(file('png','4100x16')).expect(422);
  await send(Buffer.alloc(5*1024*1024+1)).expect(413);
  assert.equal((await readdir(root)).length,1);
  await read(initial.customAvatar).expect(200);
  const jpeg=(await send(file('mjpeg')).expect(200)).body.user;
  assert.notEqual(jpeg.customAvatar,initial.customAvatar);
  await read(initial.customAvatar).expect(404);
  const webp=(await send(file('libwebp')).expect(200)).body.user;
  assert.equal((await readdir(root)).length,1);
  await read(webp.customAvatar).expect(200);

  const refresh=session=>request(app).post('/auth/refresh').set('Cookie','refreshToken='+session.refreshToken);
  const restored=await refresh(b).expect(200);
  assert.equal(restored.body.user.customAvatar,webp.customAvatar);
  const removed=await request(app).post('/picture/avatar/remove').set('Authorization',bearer(b)).expect(200);
  assert.equal(removed.body.user.customAvatar,null);
  assert.equal(removed.body.user.avatarUrl,googlePicture);
  assert.deepEqual(await readdir(root),[]);

  await request(app).post('/auth/account/logout-all').expect(401);
  await request(app).post('/auth/account/logout-all').set('Authorization',bearer(a)).expect(204).expect('Set-Cookie',/refreshToken=;/);
  for(const session of [a,a2]){
    await refresh(session).expect(401);
    await request(app).post('/picture/avatar/remove').set('Authorization',bearer(session)).expect(401);
  }
  await request(app).post('/picture/avatar/remove').set('Authorization',bearer(b)).expect(200);

  const mock=t.mock.method(mail,'sendCode',async()=>{});
  const forgot=email=>request(app).post('/auth/forgot').send({email});
  for(const email of [first.email,second.email,'missing@example.test']){
    assert.deepEqual((await forgot(email).expect(202)).body,{sent:true});
    await forgot(email).expect(429);
  }
  assert.equal(mock.mock.callCount(),1);
  assert.equal(mock.mock.calls[0].arguments[0],first.email);
  const code=mock.mock.calls[0].arguments[2];
  await request(app).post('/auth/forgot/verify').send({email:second.email,code}).expect(400);
  const proof=await request(app).post('/auth/forgot/verify').send({email:first.email,code}).expect(200);
  const reset={email:first.email,password:'Replacement-password-23',grant:proof.body.grant};
  await request(app).post('/auth/reset').send(reset).expect(204);
  await request(app).post('/auth/reset').send(reset).expect(400);

  // Separate avatar read & logout quotas from sensitive authLimiter
  const third = await User.create({ email: 'third@example.test', name: 'Third', passwordHash: 'unused' });
  const c = await issueSession(third);
  const avatarSaved = (await request(app)
    .post('/auth/account/avatar')
    .set('Authorization', bearer(c))
    .attach('avatar', file('png'), { filename: 'avatar.png', contentType: 'image/png' })
    .expect(200)).body.user;
  for (let i = 0; i < 35; i += 1) {
    await request(app)
      .get('/auth/account/avatar/' + avatarSaved.customAvatar)
      .set('Authorization', bearer(c))
      .expect(200);
  }
  await request(app)
    .post('/auth/logout')
    .set('Cookie', 'refreshToken=' + c.refreshToken)
    .expect(204);

  let hitAuthLimit = false;
  for (let i = 0; i < 35; i += 1) {
    const res = await request(app).post('/auth/login').send({ email: 'third@example.test', password: 'wrong-password' });
    if (res.status === 429) {
      hitAuthLimit = true;
      break;
    }
  }
  assert.equal(hitAuthLimit, true, 'authLimiter must still protect sensitive login attempts');
  await request(app)
    .post('/auth/logout')
    .set('Cookie', 'refreshToken=' + c.refreshToken)
    .expect(204);
  await request(app)
    .get('/auth/account/avatar/' + avatarSaved.customAvatar)
    .set('Authorization', bearer(c))
    .expect(200);
});
