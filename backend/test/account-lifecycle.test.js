import assert from 'node:assert/strict';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import mongoose from 'mongoose';
import { User } from '../src/models/user.js';
import { admit, beginDeletion, release, withAccount } from '../src/services/accountLifecycle.js';
import { mediaRoot, saveImportedVideo } from '../src/modules/videos/videos.storage.js';
import { reconcileUploadIntent } from '../src/modules/videos/videos.uploadRecovery.js';

test('account admission, upload crash recovery and deletion are fenced by owner',async t=>{
  const uri = new URL(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017');
  uri.pathname = '/lifecycle_test_'+randomUUID().replaceAll('-','');
  await mongoose.connect(uri.href,{serverSelectionTimeoutMS:3000});
  t.after(async()=>{await mongoose.connection.dropDatabase();await mongoose.disconnect();});
  const [a,b] = await User.create(['a','b'].map(name=>({email:name+'@fixture.test',name,passwordHash:'test'})));
  const filesBefore = await readdir(mediaRoot);
  const update = User.updateOne.bind(User);
  const intercepted = t.mock.method(User,'updateOne',(filter,change,...rest)=>{
    if (change.$push?.accountOperations?.kind === 'upload') throw Error('Reservation failed');
    return update(filter,change,...rest);
  });
  try {
    await assert.rejects(saveImportedVideo([Buffer.from('x')],1,new AbortController().signal,a.id),/Reservation failed/);
    assert.deepEqual(await readdir(mediaRoot),filesBefore);
  } finally { intercepted.mock.restore(); }
  const file = randomUUID()+'.mp4', token = await admit(a.id,'upload',file,path.resolve(mediaRoot));
  await release(b.id,token);
  assert.equal(await beginDeletion(a.id),false);
  await assert.rejects(reconcileUploadIntent(b.id,token),/Missing owned/);
  const target = path.join(mediaRoot,file);
  await writeFile(target,'partial',{flag:'wx'});
  assert.equal((await reconcileUploadIntent(a.id,token)).status,'needs_review');
  assert.equal(await readFile(target,'utf8'),'partial');
  await unlink(target);
  assert.equal((await reconcileUploadIntent(a.id,token)).status,'absent');
  const { issueSession, refresh } = await import('../src/modules/auth/auth.service.js');
  const { app } = await import('../src/app.js');
  const { processPublish } = await import('../src/jobs/publishWorker.js');
  const session = await issueSession(a);
  assert.equal(await beginDeletion(a.id),true);
  await request(app).get('/api/auth/me').set('Authorization','Bearer '+session.accessToken).expect(401);
  await assert.rejects(refresh(session.refreshToken),{code:'ACCOUNT_UNAVAILABLE'});
  const youtube = new Proxy({}, {get(){assert.fail('Provider accessed after deletion began');}});
  await assert.rejects(processPublish({data:{userId:a.id,postId:b.id,delivery:1}},{youtube}),
    {code:'ACCOUNT_UNAVAILABLE'});
  assert.equal((await User.findById(a.id)).sessionVersion,1);
  let executed = false;
  await assert.rejects(withAccount(a.id,'job',()=>{executed=true;}),{code:'ACCOUNT_UNAVAILABLE'});
  assert.equal(executed,false);
  await withAccount(b.id,'job',async()=>assert.equal(await beginDeletion(b.id),false));
  const content = Buffer.from('test');
  async function* input() {
    const owner = await User.findOne({_id:b.id}).select('+accountOperations').lean();
    assert.equal(owner.accountOperations.filter(op=>op.kind==='upload').length,1);
    yield content;
  }
  const saved = await saveImportedVideo(input(),content.length,new AbortController().signal,b.id);
  assert.equal(await beginDeletion(b.id),false);
  await unlink(saved.path);
  await reconcileUploadIntent(b.id,saved.uploadClaim);
  await assert.rejects(saveImportedVideo([content],content.length+1,new AbortController().signal,b.id));
  assert.equal(await beginDeletion(b.id),true);
  const c = await User.create({email:'c@fixture.test',name:'C',passwordHash:'test'});
  await User.collection.updateOne({_id:c._id},{$unset:{sessionVersion:1}});
  const [deleting,claim] = await Promise.all([
    beginDeletion(c.id),admit(c.id,'race').catch(error=>{
      assert.equal(error.code,'ACCOUNT_UNAVAILABLE'); return null;
    }),
  ]);
  assert.notEqual(deleting,Boolean(claim));
  if (claim) {
    await release(c.id,claim);
    assert.equal(await beginDeletion(c.id),true);
  }
  assert.equal((await User.findById(c.id)).sessionVersion,1);
  const d = await User.create({email:'d@fixture.test',name:'D',passwordHash:'test'});
  await assert.rejects(withAccount(d.id,'database-write',async()=>{
    throw Object.assign(new Error('lost acknowledgement'),{name:'MongoNetworkError'});
  }),/lost acknowledgement/);
  assert.equal(await beginDeletion(d.id),false);
});
