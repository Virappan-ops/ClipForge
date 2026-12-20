import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mongoose from 'mongoose';

process.env.MAX_ACCOUNT_OPERATIONS = '1';
const { admit, release, beginDeletion } = await import('../src/services/accountLifecycle.js');
const { User } = await import('../src/models/user.js');

test('account operation cap is atomic across concurrent admissions, isolated by owner and preserves deletion fencing', async t => {
  const uri = new URL(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017');
  uri.pathname = '/resource_limits_' + randomUUID().replaceAll('-', '');
  await mongoose.connect(uri.href, { serverSelectionTimeoutMS:3000 });
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  const [a,b] = await User.create(['a','b'].map(name => ({email:name+'@limit.test',name,passwordHash:'fixture'})));
  const attempts = await Promise.allSettled([admit(a.id,'one'), admit(a.id,'two')]);
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(r => r.status === 'rejected').reason.code, 'ACCOUNT_RESOURCE_BUSY');
  const token = attempts.find(r => r.status === 'fulfilled').value;
  assert.equal(await beginDeletion(a.id), false);
  const other = await admit(b.id,'independent');
  await release(b.id,token);
  await assert.rejects(admit(a.id,'still-full'), {code:'ACCOUNT_RESOURCE_BUSY'});
  await release(a.id,token);
  assert.equal(await beginDeletion(a.id), true);
  await assert.rejects(admit(a.id,'deleted'), {code:'ACCOUNT_UNAVAILABLE'});
  await release(b.id,other);
});
