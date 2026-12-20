import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import test from 'node:test';
import request from 'supertest';
import { User } from '../src/models/user.js';
import { app } from '../src/app.js';
import { requireEnrollment } from '../src/modules/auth/enrollment.js';
import { register } from '../src/modules/auth/auth.service.js';
import { googleUser } from '../src/modules/auth/google.js';
import { reserveEnhancedAnalysis } from '../src/modules/analysis/analysis.budget.js';
import { checkSourceDuration } from '../src/modules/videos/videos.storage.js';

test('restricted enrollment fences password/Google creation, preserves existing Google users and sends no unauthorized registration mail', async t => {
  const uri = new URL(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017');
  uri.pathname = '/hosted_enrollment_' + randomUUID().replaceAll('-','');
  await mongoose.connect(uri.href, {serverSelectionTimeoutMS:3000});
  const original = {...process.env};
  t.after(async () => {
    for (const key of ['ENROLLMENT_MODE','ENROLLMENT_EMAILS','GOOGLE_LOGIN_CLIENT_ID']) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key]=original[key];
    }
    await mongoose.connection.dropDatabase(); await mongoose.disconnect();
  });
  process.env.ENROLLMENT_MODE='restricted';
  process.env.ENROLLMENT_EMAILS='invited@fixture.test';
  process.env.GOOGLE_LOGIN_CLIENT_ID='fixture-client';
  assert.doesNotThrow(() => requireEnrollment('INVITED@fixture.test'));
  assert.throws(() => requireEnrollment('other@fixture.test'), {code:'ENROLLMENT_RESTRICTED'});
  await request(app).post('/api/auth/register').send({email:'other@fixture.test',name:'Other',password:'fixture-password-123'}).expect(403);
  await request(app).post('/api/auth/register/resend').send({email:'other@fixture.test'}).expect(403);
  await assert.rejects(register({email:'other@fixture.test',name:'Other',password:'fixture-password-123'}), {code:'ENROLLMENT_RESTRICTED'});
  const nonce='a'.repeat(64);
  const claims={aud:'fixture-client',iss:'accounts.google.com',exp:Date.now()/1000+60,
    email_verified:true,email:'other@fixture.test',sub:'fixture-sub',nonce};
  const verify=async()=>({getPayload:()=>claims});
  await assert.rejects(googleUser('fixture',nonce,verify,async()=>true),{code:'ENROLLMENT_RESTRICTED'});
  assert.equal(await User.countDocuments(),0);
  const existing=await User.create({email:claims.email,name:'Existing',googleSubject:claims.sub});
  assert.equal(String((await googleUser('fixture',nonce,verify,async()=>true))._id),existing.id);
  claims.email='invited@fixture.test';claims.sub='invited-sub';
  assert.equal((await googleUser('fixture',nonce,verify,async()=>true)).email,claims.email);
  process.env.ENROLLMENT_EMAILS='*@fixture.test';
  assert.throws(()=>requireEnrollment('any@fixture.test'),/exact email/);
  process.env.ENROLLMENT_MODE='typo';
  assert.throws(()=>requireEnrollment('any@fixture.test'),/ENROLLMENT_MODE/);
  process.env.ENROLLMENT_MODE='open';
  assert.doesNotThrow(()=>requireEnrollment('any@fixture.test'));
});

test('enhanced daily budget is atomic, owner-scoped, forward-only across UTC midnight and deletion-safe',async t=>{
  const uri=new URL(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017');
  uri.pathname='/hosted_budget_'+randomUUID().replaceAll('-','');
  await mongoose.connect(uri.href,{serverSelectionTimeoutMS:3000});
  t.after(async()=>{await mongoose.connection.dropDatabase();await mongoose.disconnect();});
  const [a,b]=await User.create(['a','b'].map(name=>({email:name+'@budget.test',name,passwordHash:'fixture'})));
  const options={maximum:3,now:new Date('2026-12-19T23:59:00Z')};
  const results=await Promise.allSettled(Array.from({length:12},()=>reserveEnhancedAnalysis(a.id,options)));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,3);
  for(const r of results.filter(r=>r.status==='rejected')) assert.equal(r.reason.code,'ENHANCED_DAILY_LIMIT');
  await reserveEnhancedAnalysis(b.id,options);
  await reserveEnhancedAnalysis(a.id,{...options,now:new Date('2026-12-20T00:00:00Z')});
  await assert.rejects(reserveEnhancedAnalysis(a.id,options),{code:'ENHANCED_DAILY_LIMIT'});
  const saved=await User.findById(a.id).select('+enhancedBudget');
  assert.equal(saved.enhancedBudget.day,'2026-12-20');assert.equal(saved.enhancedBudget.used,1);
  await User.updateOne({_id:b.id},{$set:{deletionState:'deleting'}});
  await assert.rejects(reserveEnhancedAnalysis(b.id,options),{code:'ACCOUNT_UNAVAILABLE'});
  await reserveEnhancedAnalysis(a.id,{maximum:0});
});

test('hosted duration limit preserves the exact one-hour boundary',()=>{
  assert.doesNotThrow(()=>checkSourceDuration(3600,3600));
  assert.throws(()=>checkSourceDuration(3600.001,3600),{code:'SOURCE_TOO_LONG'});
  assert.doesNotThrow(()=>checkSourceDuration(7200,0));
});
