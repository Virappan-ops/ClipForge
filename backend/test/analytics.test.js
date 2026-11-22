import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test,{before,after} from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const dbName='clipforge_analytics_test_'+randomUUID().replaceAll('-','');
Object.assign(process.env,{MONGO_URI:'mongodb://127.0.0.1:27017/'+dbName,
  JWT_ACCESS_SECRET:randomUUID(),JWT_REFRESH_SECRET:randomUUID(),
  TOKEN_ENC_KEY:randomBytes(32).toString('base64')});
const {app}=await import('../src/app.js');
const {Metric,Post,SocialAccount}=await import('../src/models/social.js');
const {signAccessToken}=await import('../src/modules/auth/auth.tokens.js');
const {analyticsScopes}=await import('../src/modules/social/youtube.oauth.js');
const {upgradeAnalytics}=await import('../src/modules/social/publish.service.js');
const {tokenCrypto}=await import('../src/modules/social/tokenCrypto.js');
const {analyticsClient,pacificDate}=await import('../src/modules/analytics/youtube.analytics.js');
const {dayMs}=await import('../src/modules/analytics/analytics.service.js');
const {dispatchMetrics,processMetric}=await import('../src/jobs/metricsWorker.js');
const {User}=await import('../src/models/user.js');
const id=()=>new mongoose.Types.ObjectId();
let userId,auth,foreign;
before(async()=>{
  await mongoose.connect(process.env.MONGO_URI,{serverSelectionTimeoutMS:3000});
  await Metric.init();
  userId=id();
  await User.create({_id:userId,name:'Analytics fixture',email:'owner@analytics.test',passwordHash:'unused'});
  const outsider=await User.create({name:'Other owner',email:'other@analytics.test',passwordHash:'unused'});
  auth={Authorization:'Bearer '+await signAccessToken(userId)};
  foreign={Authorization:'Bearer '+await signAccessToken(outsider._id)};
});
after(async()=>{
  if (mongoose.connection.name===dbName) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
async function fixture(enabled=true) {
  const accountId=id(),shortId=id();
  const channelId='UC'+randomUUID().replaceAll('-','').slice(0,22);
  const account=await SocialAccount.create({_id:accountId,userId,platform:'youtube',externalId:channelId,displayName:'Fixture',
    status:'connected',credentialVersion:1,analyticsEnabled:enabled,
    analyticsCheckedAt:new Date(),scopes:enabled ? analyticsScopes : analyticsScopes.slice(0,1),
    accessTokenEnc:tokenCrypto().seal('test-access',userId,accountId,'access'),expiresAt:new Date(Date.now()+dayMs),
    refreshTokenEnc:tokenCrypto().seal('test-refresh',userId,accountId,'refresh')});
  const post=await Post.create({userId,shortId,socialAccountId:accountId,channelId,platform:'youtube',title:'Fixture',
    status:'scheduled',visibility:'private',remoteId:'fixture0001',scheduledAt:new Date(Date.now()-6*dayMs),
    uploadAt:new Date(Date.now()-8*dayMs)});
  return {account,post,key:{userId,_id:post._id},url:'/api/analytics/channels/'+accountId,
    delivery:kind=>({name:'pull',data:{userId,accountId,postId:post._id,generation:0,kind}})};
}

test('Analytics credential upgrade preserves publishing on denial, partial grant, missing refresh, mismatch and version race',async()=>{
  const {account}=await fixture(false);
  const channelId=account.externalId;
  const filter={userId,_id:account._id};
  const binding={code:'mock',verifier:'mock',analytics:{id:account.id,channelId,credentialVersion:1}};
  const fields={access_token:'candidate',refresh_token:'candidate-refresh',expires_in:3600,scope:analyticsScopes.join(' ')};
  const provider={connect:async()=>fields,refresh:async()=>fields,channel:async()=>({externalId:channelId})};
  const before=await SocialAccount.findOne(filter).select('+refreshTokenEnc +accessTokenEnc').lean();
  for (const override of [
    {connect:async()=>{throw Error('denied');}},
    {connect:async()=>({...fields,scope:analyticsScopes[0]})},
    {connect:async()=>({...fields,refresh_token:undefined})},
    {refresh:async()=>({...fields,scope:analyticsScopes[0]})},
    {channel:async()=>({externalId:'other'})},
  ]) {
    await assert.rejects(upgradeAnalytics(userId,binding,{...provider,...override}));
    assert.deepEqual(await SocialAccount.findOne(filter).select('+refreshTokenEnc +accessTokenEnc').lean(),before);
  }
  await assert.rejects(upgradeAnalytics(userId,binding,{...provider,refresh:async()=>{
    await SocialAccount.updateOne(filter,{$inc:{credentialVersion:1}});
    return fields;
  }}));
  assert.equal((await SocialAccount.findOne(filter).select('+accessTokenEnc')).accessTokenEnc,before.accessTokenEnc);
  await upgradeAnalytics(userId,{...binding,analytics:{...binding.analytics,credentialVersion:2}},provider);
  const saved=await SocialAccount.findOne(filter).lean();
  assert.equal(saved.analyticsEnabled,true);
  assert.deepEqual(saved.scopes,analyticsScopes);
});

test('publication must be confirmed before milestones, overdue work resumes, and snapshots deduplicate',async()=>{
  const {account,post,key,delivery}=await fixture();
  const channelId=account.externalId;
  const now=new Date();
  const actual=new Date(+now-3*dayMs);
  const remote={id:post.remoteId,snippet:{channelId,publishedAt:actual.toISOString()},status:{privacyStatus:'public'}};
  const jobs=[];
  const queue={add:async(name,data)=>jobs.push({name,data})};
  await dispatchMetrics(queue,now);
  assert.deepEqual(jobs.filter(job=>job.data.postId===post.id).map(job=>job.data.kind),['verify']);
  const youtube={getStatus:async()=>remote};
  let pulls=0;
  const report=async (_token,_id,start,end)=>{
    pulls++;
    assert.equal(start,pacificDate(actual));
    assert.equal(end,pacificDate(new Date(+actual+2*dayMs)));
    return {availability:'available',views:0};
  };
  await processMetric(delivery('h48'),{youtube,report,now});
  assert.equal(pulls,0);
  await processMetric(delivery('verify'),{youtube:{getStatus:async()=>({...remote,status:{privacyStatus:'private'}})},report,now});
  assert.equal((await Post.findOne(key)).publishedAt,undefined);
  const later=new Date(+now+2*3600000);
  await processMetric(delivery('verify'),{youtube,report,now:later});
  assert.equal(+(await Post.findOne(key)).publishedAt,+actual);
  jobs.length=0;
  await dispatchMetrics(queue,later);
  assert.deepEqual(jobs.filter(job=>job.data.postId===post.id).map(job=>job.data.kind),['h48']);
  await Promise.all([processMetric(delivery('h48'),{youtube,report,now:later}),
    processMetric(delivery('h48'),{youtube,report,now:later})]);
  assert.equal(pulls,1);
  assert.equal(await Metric.countDocuments({userId,postId:post._id}),1);
});

test('direct API excludes expired snapshots, isolates owners, and deletion fences a concurrent pull',async()=>{
  const {account,post,key,url,delivery}=await fixture();
  const channelId=account.externalId;
  const actual=new Date(Date.now()-dayMs);
  await Post.updateOne(key,{$set:{publishedAt:actual,'analytics.publicationGeneration':0,'analytics.publicationCheckedAt':actual}});
  await Metric.collection.dropIndex('expiresAt_1');
  const old=await Metric.create({userId,postId:post.id,accountId:account.id,channelId,remoteId:post.remoteId,
    generation:0,pullKey:'expired',source:'actual',availability:'available',pulledAt:new Date(Date.now()-31*dayMs),
    expiresAt:new Date(Date.now()-1000),views:99});
  await request(app).get(url).set(foreign).expect(404);
  assert.equal((await request(app).get(url).set(auth).expect(200)).body.rows[0].snapshot,null);
  assert.ok(await Metric.exists({userId,_id:old._id}));
  const refresh=()=>request(app).post('/api/analytics/posts/'+post.id+'/refresh').set(auth).expect(202);
  const [first,second]=await Promise.all([refresh(),refresh()]);
  assert.equal(first.body.pullId,second.body.pullId);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const pulling=processMetric(delivery('manual-'+first.body.pullId),{
    youtube:{getStatus:async()=>({id:post.remoteId,snippet:{channelId,publishedAt:actual.toISOString()},
      status:{privacyStatus:'public'}})},
    report:async()=>{entered.resolve();await resume.promise;return {availability:'available',views:42};},
  });
  await Promise.race([entered.promise,pulling.then(()=>assert.fail('Pull did not reach the mocked report'))]);
  try {
    await request(app).delete(url+'/snapshots').set(foreign).expect(404);
    await request(app).delete(url+'/snapshots').set(auth).expect(204);
  } finally { resume.resolve(); }
  await pulling;
  assert.equal(await Metric.countDocuments({userId,accountId:account.id}),0);
  assert.deepEqual((await request(app).get(url).set(auth).expect(200)).body.rows,[]);
  const remaining=await SocialAccount.findOne({userId,_id:account._id}).select('+refreshTokenEnc');
  assert.equal(remaining.status,'connected');
  assert.equal(remaining.credentialVersion,1);
  assert.equal(remaining.refreshTokenEnc,account.refreshTokenEnc);
});

test('seven-day pull survives worker expiry and backs off on provider quota',async()=>{
  const {account,post,key,delivery}=await fixture();
  const now=new Date();
  const actual=new Date(+now-8*dayMs);
  await Post.updateOne(key,{$set:{publishedAt:actual,'analytics.publicationGeneration':0,'analytics.publicationCheckedAt':actual,'analytics.h48':0,
    'analytics.claim':'abandoned','analytics.claimUntil':new Date(+now-1000),'analytics.workKey':'d7','analytics.attempts':1}});
  const youtube={getStatus:async()=>({id:post.remoteId,snippet:{channelId:account.externalId,
    publishedAt:actual.toISOString()},status:{privacyStatus:'public'}})};
  let calls=0;
  const report=async()=>{
    if (++calls===1) throw Object.assign(Error('fixture quota'),{code:'ANALYTICS_QUOTA',details:{retryMs:3*3600000}});
    return {availability:'available',views:4};
  };
  await processMetric(delivery('d7'),{youtube,report,now});
  await processMetric(delivery('d7'),{youtube,report,now:new Date(+now+3600000)});
  assert.equal(calls,1);
  await processMetric(delivery('d7'),{youtube,report,now:new Date(+now+3*3600000)});
  const metric=await Metric.findOne({userId,postId:post.id,availability:'available'}).lean();
  assert.equal(calls,2);
  assert.equal(metric.endDate,pacificDate(new Date(+actual+7*dayMs)));
  assert.equal((await Post.findOne(key)).analytics.d7,0);
});

test('Analytics report treats observed zero and absent values separately',async()=>{
  const headers=[{name:'views'},{name:'averageViewDuration'}];
  const client=analyticsClient(async url=>{
    const query=new URL(url).searchParams;
    assert.equal(query.get('filters'),'video==fixture0001');
    assert.equal(query.get('ids'),'channel==MINE');
    return Response.json(query.has('dimensions') ? {columnHeaders:[{name:'day'}],rows:[['2026-11-19']]} :
      {columnHeaders:headers,rows:[[0,null]]});
  });
  assert.deepEqual(await client('mock','fixture0001','2026-11-18','2026-11-20'),
    {availability:'available',availableThrough:'2026-11-19',views:0});
  assert.deepEqual(await analyticsClient(async()=>Response.json({}))('mock','fixture0001','2026-11-18','2026-11-20'),
    {availability:'unavailable'});
});
