import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { beginOAuth,consumeOAuth,exchangeCode,validateRedirect } from '../src/modules/social/youtube.oauth.js';
import { tokenCrypto } from '../src/modules/social/tokenCrypto.js';
import { createYouTube } from '../src/modules/social/youtube.publisher.js';

const config = {client_id:'example',client_secret:'fixture',redirect_uri:'http://127.0.0.1:4000/api/social/callback/youtube'};
const session='https://www.googleapis.com/upload/youtube/v3/videos?upload_id=fixture';
const remote={id:'abc12345678',status:{privacyStatus:'private'},snippet:{channelId:'channel'}};

test('YouTube callback configuration requires exact safe path and production HTTPS',()=>{
  const good='https://api.example.test/api/social/callback/youtube';
  assert.equal(validateRedirect(good,true),good);
  assert.equal(validateRedirect(config.redirect_uri,false),config.redirect_uri);
  for(const value of [config.redirect_uri,good+'?code=bad',good+'#fragment',
    'https://user:secret@api.example.test/api/social/callback/youtube','https://api.example.test/wrong']) {
    assert.throws(()=>validateRedirect(value,true),{code:'SOCIAL_UNCONFIGURED'});
  }
});

test('OAuth uses owner and browser-bound one-time state, expiry and S256 PKCE', async () => {
  const entries = new Map();
  const store = {
    async set(key,value,options) { assert.deepEqual(options,{EX:300,NX:true});entries.set(key,value);return 'OK'; },
    async getDel(key) { const prior=entries.get(key);entries.delete(key);return prior; },
  };
  const flow = await beginOAuth('owner',{store,config});
  await assert.rejects(consumeOAuth(flow.state,'A'.repeat(43),{store}),{code:'OAUTH_STATE'});
  const state = await consumeOAuth(flow.state,flow.browser,{store});
  assert.equal(state.userId,'owner');
  const url = new URL(flow.url);
  assert.equal(url.searchParams.get('code_challenge_method'),'S256');
  assert.equal(url.searchParams.get('code_challenge'),createHash('sha256').update(state.verifier).digest('base64url'));
  assert.equal(url.searchParams.get('access_type'),'offline');
  await assert.rejects(consumeOAuth(flow.state,flow.browser,{store}),{code:'OAUTH_STATE'});
  const expired = await beginOAuth('owner',{store,config});entries.clear();
  await assert.rejects(consumeOAuth(expired.state,expired.browser,{store}),{code:'OAUTH_STATE'});
  await exchangeCode('fixture',state.verifier,async (url,options) => {
    assert.equal(url,'https://oauth2.googleapis.com/token');
    assert.equal(options.body.get('code_verifier'),state.verifier);
    return Response.json({access_token:'mock-token',expires_in:3600});
  },config);
});

test('AES-GCM rejects owner, record, field swaps and changed authentication tags', () => {
  const crypto = tokenCrypto(randomBytes(32).toString('base64'));
  const first = crypto.seal('fixture','owner','account','access');
  assert.notEqual(first,crypto.seal('fixture','owner','account','access'));
  assert.equal(crypto.open(first,'owner','account','access'),'fixture');
  const [nonce,tag,data] = first.split('.');
  const corrupted = Buffer.from(tag,'base64url');corrupted[0]^=1;
  for (const args of [[first,'other','account','access'],[first,'owner','other','access'],
    [first,'owner','account','refresh'],[[nonce,corrupted.toString('base64url'),data].join('.'),'owner','account','access']]) {
    assert.throws(() => crypto.open(...args),{code:'CREDENTIAL_UNAVAILABLE'});
  }
});

test('resumable protocol starts private, resumes confirmed offsets and fails closed on lost final response', async () => {
  const replies = [new Response(null,{headers:{Location:session}}),
    new Response(null,{status:308,headers:{Range:'bytes=0-3'}}),Response.json(remote,{status:201})];
  const calls=[];
  const youtube=createYouTube(async (url,options) => {
    calls.push({url,options});
    if (!replies.length) throw new Error('lost network response');
    return replies.shift();
  });
  const url=await youtube.begin({title:'Fixture',hashtag:[]},'mock',8);
  assert.equal(JSON.parse(calls[0].options.body).status.privacyStatus,'private');
  assert.deepEqual(await youtube.probe(url,'mock',8),{next:4});
  assert.equal(calls[1].options.headers['Content-Range'],'bytes */8');
  assert.deepEqual(await youtube.publish(url,'mock',{offset:4,bytes:Buffer.alloc(4),length:8}),
    {video:{id:remote.id,privacy:'private',channelId:'channel'}});
  assert.equal(calls[2].options.headers['Content-Range'],'bytes 4-7/8');
  await assert.rejects(youtube.publish(url,'mock',{offset:4,bytes:Buffer.alloc(4),length:8}),{code:'REMOTE_OUTCOME_UNKNOWN'});
  await assert.rejects(createYouTube(async () => new Response(null,{status:404})).probe(url,'mock',8),
    {code:'REMOTE_OUTCOME_UNKNOWN'});
  await assert.rejects(youtube.probe('https://other.example/upload?upload_id=x','mock',8),{code:'REMOTE_OUTCOME_UNKNOWN'});
});

test('quota exhaustion and rate limiting are distinct sanitized API errors', async () => {
  const error = reason => Response.json({error:{errors:[{reason}],message:'mock private data'}},{status:403});
  const quota = createYouTube(async () => error('quotaExceeded'));
  await assert.rejects(quota.begin({},'mock',8),{code:'YOUTUBE_QUOTA',message:'YouTube quota or upload limit reached'});
  const limited = createYouTube(async () => error('rateLimitExceeded'));
  await assert.rejects(limited.probe(session,'mock',8),{code:'YOUTUBE_TEMPORARY'});
});

test('visibility update retains unrelated writable status fields and explicit confirmation determines privacy', async () => {
  const future='2030-01-01T00:00:00.000Z';
  const video={...remote,status:{privacyStatus:'private',embeddable:false,license:'youtube',
    uploadStatus:'processed',selfDeclaredMadeForKids:false}};
  const youtube=createYouTube(async (_url,options) => {
    const request = JSON.parse(options.body);
    assert.deepEqual(request,{id:remote.id,status:{privacyStatus:'private',embeddable:false,license:'youtube',
      selfDeclaredMadeForKids:false,publishAt:future}});
    return Response.json(request);
  });
  await youtube.updateVisibility(video,'mock',future);
});
