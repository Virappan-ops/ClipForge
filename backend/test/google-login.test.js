import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');
process.env.GOOGLE_LOGIN_CLIENT_ID = 'test-client';
const { googleUser } = await import('../src/modules/auth/google.js');
const { User } = await import('../src/models/user.js');
const nonce = 'a'.repeat(64);
const valid = { aud:'test-client', iss:'accounts.google.com', exp:Math.floor(Date.now()/1000)+60,
  email:'test@example.test', sub:'google-sub', email_verified:true, nonce };
const ticket = data => async () => ({ getPayload: () => data });
test('Google login rejects invalid signature, claims and mismatched browser nonce', async () => {
  await assert.rejects(googleUser('bad', nonce, async () => { throw Error(); }), /verification failed/);
  for (const change of [{ aud:'other' },{ iss:'other' },{ exp:0 },{ email_verified:false },{ nonce:'other' }]) {
    await assert.rejects(googleUser('fixture',nonce,ticket({ ...valid,...change })), /Invalid or expired/);
  }
});
test('Google login uses the verified subject, consumes a challenge once and refuses email collisions', async t => {
  let available = true;
  const consume = async () => { const result = available; available = false; return result; };
  t.mock.method(User,'findOne',async query => { assert.deepEqual(query,{ googleSubject:valid.sub }); return null; });
  const create = t.mock.method(User,'create',async data => data);
  assert.equal((await googleUser('fixture',nonce,ticket(valid),consume)).googleSubject, valid.sub);
  await assert.rejects(googleUser('fixture',nonce,ticket(valid),consume),/expired/);
  available = true;
  create.mock.mockImplementation(async () => { throw Object.assign(Error(),{ code:11000 }); });
  await assert.rejects(googleUser('fixture',nonce,ticket(valid),consume),{code:'ACCOUNT_CONFLICT'});
});

test('Google sign-in clears a missing or invalid picture without changing the custom avatar', async t => {
  const existing={id:'owner',customAvatar:'custom',avatarUrl:'https://lh3.googleusercontent.com/previous',email:valid.email};
  t.mock.method(User,'findOne',async()=>existing);
  t.mock.method(User,'findOneAndUpdate',async (filter,update)=>{
    assert.deepEqual(filter,{deletionState:{$exists:false},_id:'owner',googleSubject:valid.sub});
    assert.equal(update.$set.customAvatar,undefined);
    assert.equal(update.$unset?.customAvatar,undefined);
    const result={...existing,...update.$set};
    for(const key of Object.keys(update.$unset ?? {}))delete result[key];
    return result;
  });
  for(const picture of [undefined,'https://invalid.example.test/image.png']){
    const result=await googleUser('fixture',nonce,ticket({...valid,picture}),async()=>true);
    assert.equal(result.avatarUrl,undefined);
    assert.equal(result.customAvatar,'custom');
  }
  const picture='https://lh3.googleusercontent.com/current';
  const result=await googleUser('fixture',nonce,ticket({...valid,picture}),async()=>true);
  assert.equal(result.avatarUrl,picture);
  assert.equal(result.customAvatar,'custom');
});
