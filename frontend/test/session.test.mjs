import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptSession, accountRequest, authRequest, clearAvatarCache, deleteAccount, loadAvatarUrl, logout, restore, signIn, useSession } from '../src/services/session.js';
import { editApi } from '../src/services/edits.js';

test('registration waits for email proof and only settings requests use the resulting bearer', async t => {
  useSession.setState({token:'',user:null,status:'guest'});
  const user={id:'test-owner'};
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    if(url.pathname.endsWith('/register')) return globalThis.Response.json({sent:true},{status:202});
    if(url.pathname.endsWith('/register/verify')){
      assert.equal(options.headers.Authorization,undefined);
      return globalThis.Response.json({user,accessToken:'test-bearer'});
    }
    assert.equal(url.pathname,'/api/auth/account/name');
    assert.equal(options.headers.Authorization,'Bearer test-bearer');
    return globalThis.Response.json({user});
  });
  await authRequest('register',{});
  assert.equal(useSession.getState().user,null);
  await signIn('register/verify',{});
  assert.deepEqual(useSession.getState().user,user);
  await accountRequest('name',{name:'Example'});
});

test('restoration shares a refresh request and logout clears account and bearer together', async t => {
  const session = { user: { id:'owner' }, accessToken:'fixture-bearer' };
  const calls = [];
  t.mock.method(globalThis,'fetch',async (url,options) => {
    calls.push(url.pathname);
    assert.equal(options.credentials,'include');
    return url.pathname.endsWith('/logout') ? new globalThis.Response(null,{status:204}) : globalThis.Response.json(session);
  });
  await Promise.all([restore(),restore()]);
  assert.equal(useSession.getState().user.id,'owner');
  assert.deepEqual(calls,['/api/auth/refresh']);
  await logout();
  assert.equal(useSession.getState().user,null);
  assert.equal(useSession.getState().token,'');
});
test('expired refresh cookie clears the protected session', async t => {
  acceptSession({ user:{ id:'old' },accessToken:'old-bearer' });
  t.mock.method(globalThis,'fetch',async ()=>globalThis.Response.json({error:{message:'Expired'}},{status:401}));
  await restore();
  assert.equal(useSession.getState().status,'guest');
  assert.equal(useSession.getState().user,null);
});
test('an active editor autosave uses the rotated bearer on its next save', async t => {
  let token='first';
  const headers=[];
  t.mock.method(globalThis,'fetch',async (_url,options)=>{
    headers.push(options.headers.Authorization);
    return globalThis.Response.json({});
  });
  const edit=editApi('edit',()=>token);
  await edit.read();
  token='second';
  await edit.save({version:1},3);
  assert.deepEqual(headers,['Bearer first','Bearer second']);
});
test('password login challenge keeps workspace closed until verification', async t=>{
  useSession.setState({status:'guest',user:null,token:''});
  t.mock.method(globalThis,'fetch',async url=>globalThis.Response.json(
    url.pathname.endsWith('/login') ? {challengeId:'password-proof'} : {accessToken:'verified',user:{id:'owner'}}
  ));
  assert.deepEqual(await signIn('login',{}),{challengeId:'password-proof'});
  assert.equal(useSession.getState().status,'guest');
  assert.equal(useSession.getState().token,'');
  await signIn('login/verify',{challengeId:'password-proof',code:'123456'});
  assert.equal(useSession.getState().token,'verified');
});

test('logout all authenticates the request and clears the current account and token',async t=>{
  acceptSession({user:{id:'test-owner'},accessToken:'current'});
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url.pathname,'/api/auth/account/logout-all');
    assert.equal(options.headers.Authorization,'Bearer current');
    return new globalThis.Response(null,{status:204});
  });
  await logout(true);
  assert.deepEqual(useSession.getState(),{token:'',user:null,status:'guest'});
});

test('avatar upload sends authenticated multipart without overriding its boundary',async t=>{
  acceptSession({user:{id:'test-owner'},accessToken:'current'});
  const data=new globalThis.FormData();
  data.append('avatar',new globalThis.Blob(['fixture'],{type:'image/png'}),'avatar.png');
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url.pathname,'/api/auth/account/avatar');
    assert.equal(options.headers.Authorization,'Bearer current');
    assert.equal(options.headers['Content-Type'],undefined);
    assert.equal(options.body.get('avatar').name,'avatar.png');
    return globalThis.Response.json({user:{id:'test-owner',customAvatar:'saved'}});
  });
  assert.equal((await accountRequest('avatar',data)).user.customAvatar,'saved');
});

test('deleteAccount authenticates request, preserves session on busy error, and clears session on completion',async t=>{
  acceptSession({user:{id:'test-owner'},accessToken:'current'});
  let mode='busy';
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url.pathname,'/api/auth/account/delete');
    assert.equal(options.headers.Authorization,'Bearer current');
    assert.equal(JSON.parse(options.body).confirm,true);
    if(mode==='busy') return globalThis.Response.json({error:{code:'ACCOUNT_BUSY',message:'Account is busy'}},{status:409});
    return new globalThis.Response(null,{status:204});
  });
  await assert.rejects(deleteAccount({confirm:true,password:'pass'}),/Account is busy/);
  assert.equal(useSession.getState().user.id,'test-owner');
  mode='ok';
  await deleteAccount({confirm:true,password:'pass'});
  assert.deepEqual(useSession.getState(),{token:'',user:null,status:'guest'});
});

test('wrong deletion password preserves session and releases the exclusive browser lock for retry',async t=>{
  const calls=[];
  let held=false;
  const original=Object.getOwnPropertyDescriptor(globalThis.navigator,'locks');
  Object.defineProperty(globalThis.navigator,'locks',{configurable:true,value:{async request(name,...args){
    assert.equal(name,'clipforge-session');
    assert.equal(held,false,'nested acquisition would deadlock in Chrome');
    held=true;
    try { return await args.at(-1)(); } finally {held=false;}
  }}});
  t.after(()=>{if(original) Object.defineProperty(globalThis.navigator,'locks',original);else delete globalThis.navigator.locks;});
  acceptSession({user:{id:'fixture'},accessToken:'current'});
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push(url.pathname);
    assert.ok(options.signal);
    return calls.length===1 ? globalThis.Response.json({error:{code:'INVALID_CREDENTIALS',message:'Current password is incorrect'}},{status:401}) :
      new globalThis.Response(null,{status:204});
  });
  await assert.rejects(deleteAccount({confirm:true,password:'wrong'}),{code:'INVALID_CREDENTIALS'});
  assert.equal(held,false);
  assert.equal(useSession.getState().token,'current');
  assert.equal(await deleteAccount({confirm:true,password:'correct'}),'deleted');
  assert.deepEqual(calls,['/api/auth/account/delete','/api/auth/account/delete']);
});

test('expired bearer refreshes once and 202 communicates deferred deletion',async t=>{
  acceptSession({user:{id:'fixture'},accessToken:'old'});
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push(url.pathname);
    if(calls.length===1)return globalThis.Response.json({error:{code:'UNAUTHORIZED'}},{status:401});
    if(calls.length===2)return globalThis.Response.json({user:{id:'fixture'},accessToken:'new'});
    assert.equal(options.headers.Authorization,'Bearer new');
    return globalThis.Response.json({status:'deleting'},{status:202});
  });
  assert.equal(await deleteAccount({confirm:true,password:'correct'}),'deleting');
  assert.deepEqual(calls,['/api/auth/account/delete','/api/auth/refresh','/api/auth/account/delete']);
  assert.equal(useSession.getState().status,'guest');
});

test('network and non-JSON server failures preserve session without replaying deletion',async t=>{
  acceptSession({user:{id:'fixture'},accessToken:'current'});
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{
    if(++calls===1) throw new TypeError('connection lost');
    return new globalThis.Response('Unavailable',{status:503});
  });
  await assert.rejects(deleteAccount({confirm:true}),/connection lost/);
  await assert.rejects(deleteAccount({confirm:true}),{status:503});
  assert.equal(calls,2);
  assert.equal(useSession.getState().token,'current');
});

test('loadAvatarUrl deduplicates requests, reuses across token refreshes, isolates users, and revokes object URLs on key change or logout', async t => {
  clearAvatarCache();
  const created = [];
  const revoked = [];
  t.mock.method(globalThis.URL, 'createObjectURL', () => {
    const url = `blob:avatar-${created.length + 1}`;
    created.push(url);
    return url;
  });
  t.mock.method(globalThis.URL, 'revokeObjectURL', url => { revoked.push(url); });

  let fetchCount = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('/logout')) return new globalThis.Response(null, { status: 204 });
    fetchCount += 1;
    return new globalThis.Response(new globalThis.Blob([`img-${fetchCount}`], { type: 'image/png' }), { status: 200 });
  });

  acceptSession({ user: { id: 'u1', customAvatar: 'k1' }, accessToken: 'tok-1' });
  const [urlA, urlB] = await Promise.all([
    loadAvatarUrl('u1', 'k1', 'tok-1'),
    loadAvatarUrl('u1', 'k1', 'tok-1'),
  ]);
  assert.equal(urlA, 'blob:avatar-1');
  assert.equal(urlB, 'blob:avatar-1');
  assert.equal(fetchCount, 1);

  // Rotating access token with same user & avatar key does not refetch
  acceptSession({ user: { id: 'u1', customAvatar: 'k1' }, accessToken: 'tok-2' });
  assert.equal(await loadAvatarUrl('u1', 'k1', 'tok-2'), 'blob:avatar-1');
  assert.equal(fetchCount, 1);

  // Replacing customAvatar revokes old key and loads new key once
  acceptSession({ user: { id: 'u1', customAvatar: 'k2' }, accessToken: 'tok-2' });
  assert.deepEqual(revoked, ['blob:avatar-1']);
  assert.equal(await loadAvatarUrl('u1', 'k2', 'tok-2'), 'blob:avatar-2');
  assert.equal(fetchCount, 2);

  // Switching to another account revokes previous account object URL cleanly
  acceptSession({ user: { id: 'u2', customAvatar: 'k3' }, accessToken: 'tok-u2' });
  assert.deepEqual(revoked, ['blob:avatar-1', 'blob:avatar-2']);
  assert.equal(await loadAvatarUrl('u2', 'k3', 'tok-u2'), 'blob:avatar-3');
  assert.equal(fetchCount, 3);

  await logout();
  assert.deepEqual(revoked, ['blob:avatar-1', 'blob:avatar-2', 'blob:avatar-3']);
});

test('logout preserves session on 429 and refreshes once on expired logout-all token', async t => {
  acceptSession({ user: { id: 'u1' }, accessToken: 'expired-tok' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url.pathname);
    if (calls.length === 1) return globalThis.Response.json({ error: { message: 'Too many sign-out requests' } }, { status: 429 });
    if (calls.length === 2) return globalThis.Response.json({ error: { code: 'UNAUTHORIZED', message: 'Expired' } }, { status: 401 });
    if (calls.length === 3) return globalThis.Response.json({ user: { id: 'u1' }, accessToken: 'fresh-tok' });
    assert.equal(options.headers.Authorization, 'Bearer fresh-tok');
    return new globalThis.Response(null, { status: 204 });
  });

  await assert.rejects(logout(), /Too many sign-out requests/);
  assert.equal(useSession.getState().token, 'expired-tok');

  await logout(true);
  assert.deepEqual(calls, ['/api/auth/logout', '/api/auth/account/logout-all', '/api/auth/refresh', '/api/auth/account/logout-all']);
  assert.deepEqual(useSession.getState(), { token: '', user: null, status: 'guest' });
});
