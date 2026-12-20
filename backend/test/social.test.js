import { beginDeletion } from '../src/services/accountLifecycle.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes,randomUUID } from 'node:crypto';
import { mkdir,rm } from 'node:fs/promises';
import path from 'node:path';
import test,{ before,after } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const database='clipforge_social_test_'+randomUUID().replaceAll('-','');
Object.assign(process.env,{MONGO_URI:'mongodb://127.0.0.1:27017/'+database,
  JWT_ACCESS_SECRET:randomUUID(),JWT_REFRESH_SECRET:randomUUID(),
  TOKEN_ENC_KEY:randomBytes(32).toString('base64'),GOOGLE_CLIENT_ID:'mock',GOOGLE_CLIENT_SECRET:'fixture',
  GOOGLE_REDIRECT_URI:'http://127.0.0.1:4000/api/social/callback/youtube'});
const {app}=await import('../src/app.js');
const {User}=await import('../src/models/user.js');
const {Video,PermissionRecord}=await import('../src/models/media.js');
const {Short}=await import('../src/models/shorts.js');
const {SocialAccount,Post}=await import('../src/models/social.js');
const {signAccessToken}=await import('../src/modules/auth/auth.tokens.js');
const {mediaRoot}=await import('../src/modules/videos/videos.storage.js');
const {attemptPath}=await import('../src/modules/shorts/shorts.media.js');
const {closeEventTicketStore}=await import('../src/modules/events/events.tickets.js');
const {tokenCrypto}=await import('../src/modules/social/tokenCrypto.js');
const {scope}=await import('../src/modules/social/youtube.oauth.js');
const {processPublish,dispatchPublish}=await import('../src/jobs/publishWorker.js');
const {createYouTube,unknown,transient}=await import('../src/modules/social/youtube.publisher.js');
const {accessToken,connectedAccount}=await import('../src/modules/social/publish.service.js');
const {deleteShortForUser}=await import('../src/modules/shorts/shorts.delete.js');

let owner,other,auth,foreign,source,video,account;
const outputs=[];
const channelId='UC'+'x'.repeat(22);
const checklist={rights:true,channel:true,metadata:true,audience:true,disclosures:true};
const metadata={title:'ClipForge fixture',description:'Fixture',hashtags:['gaming']};
const requestApi=() => request(app);
const session='https://www.googleapis.com/upload/youtube/v3/videos?upload_id=fixture';
const binary=(res,cb)=>{
  const chunks=[];
  res.on('data',chunk=>chunks.push(chunk));
  res.on('end',()=>cb(null,Buffer.concat(chunks)));
};
const binaryPost=(url,body)=>requestApi().post(url).set(auth).send(body).buffer(true).parse(binary);
before(async () => {
  await mongoose.connect(process.env.MONGO_URI,{serverSelectionTimeoutMS:3000});
  await Promise.all([SocialAccount.init(),Post.init()]);
  [owner,other]=await User.create(['a','b'].map(name=>({name,email:name+'@social.test',passwordHash:'unused'})));
  [auth,foreign]=await Promise.all([owner,other].map(async user=>({Authorization:'Bearer '+await signAccessToken(user.id)})));
  await mkdir(mediaRoot,{recursive:true});
  source=path.join(mediaRoot,randomUUID()+'.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=navy:s=160x90:d=2','-c:v','libx264',source]);
  video=await Video.create({userId:owner.id,title:'Fixture',sourceType:'upload',filePath:source});
  await PermissionRecord.create({userId:owner.id,videoId:video.id,type:'licensed',creatorName:'Fixture studio',
    attestedBy:owner.id,attestedAt:new Date()});
  const id=new mongoose.Types.ObjectId();
  account=await SocialAccount.create({_id:id,userId:owner.id,platform:'youtube',externalId:channelId,displayName:'Mock',
    status:'connected',credentialVersion:1,expiresAt:new Date(Date.now()+600000),
    accessTokenEnc:tokenCrypto().seal('mock-access',owner.id,id,'access'),
    refreshTokenEnc:tokenCrypto().seal('mock-refresh',owner.id,id,'refresh')});
});
after(async () => {
  await closeEventTicketStore();
  try { if (mongoose.connection.name===database) await mongoose.connection.dropDatabase(); }
  finally {
    await mongoose.disconnect();
    if (source) await rm(source,{force:true});
    await Promise.all(outputs.map(file=>rm(file,{force:true})));
  }
});
async function ready() {
  const short=await Short.create({userId:owner.id,videoId:video.id,momentId:new mongoose.Types.ObjectId(),
    status:'ready',delivery:1,attemptToken:randomUUID()});
  const file=await attemptPath(short,short.attemptToken,{create:true});
  await import('node:fs/promises').then(({copyFile})=>copyFile(source,file));
  outputs.push(file);
  await Short.updateOne({userId:owner.id,_id:short.id},{renderPath:file});
  return short;
}
const payload = short => ({...metadata,shortId:short.id,accountId:account.id,checklist,
  madeForKids:false,synthetic:false,paidPromotion:false});

test('publication admission and Short deletion exclude each other without altering the accepted Post',async()=>{
  const short=await ready();
  const original=Post.create;
  let entered, resume;
  const enteredPromise=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{resume=resolve;});
  Post.create=async function(...args){entered();await gate;return original.apply(this,args);};
  let pending;
  try {
    pending=start(payload(short)).then(response=>response);
    await enteredPromise;
    assert.equal((await Short.findById(short.id)).publishingClaims.length,1);
    await assert.rejects(deleteShortForUser(owner.id,short.id),{code:'SHORT_IN_USE'});
    resume();
    const accepted=await pending;
    assert.equal(accepted.status,202);
    const row=await Post.findById(accepted.body.post.id).lean();
    await assert.rejects(deleteShortForUser(owner.id,short.id),{code:'SHORT_IN_USE'});
    assert.equal((await Short.findById(short.id)).status,'ready');
    assert.deepEqual(await Post.findById(row._id).lean(),row);
  } finally {resume();Post.create=original;if(pending)await pending;}

  const deleted=await ready();
  await deleteShortForUser(owner.id,deleted.id);
  const blocked=await start(payload(deleted));
  assert.equal(blocked.status,409);
  assert.equal(blocked.body.error.code,'SHORT_UNAVAILABLE');
  assert.equal(await Post.exists({userId:owner.id,shortId:deleted.id}),null);
});
const start=(body,headers=auth)=>requestApi().post('/api/social/posts').set(headers).send(body);
const retry=(post,headers=auth)=>requestApi().post('/api/social/posts/'+post.id+'/retry').set(headers);
const workerJob=(post,delivery=1)=>({data:{userId:owner.id,postId:post.id,delivery}});
const postRow=post=>Post.findOne({userId:owner.id,_id:post.id}).select('+sessionEnc');
const remote={id:'private0001',snippet:{channelId},status:{privacyStatus:'private',uploadStatus:'processed'}};

test('planner schedules an owned private upload once and dispatches only when due, including after downtime',async()=>{
  const uploadAt=new Date(Date.now()+3600000).toISOString();
  const input={...payload(await ready()),uploadAt};
  await start(input,foreign).expect(409);
  await start({...input,visibility:'public'}).expect(400);
  await start({...input,uploadAt:new Date(0).toISOString()}).expect(400);
  const results=await Promise.all([start(input).expect(202),start(input).expect(202)]);
  const post=results[0].body.post;
  assert.equal(post.id,results[1].body.post.id);
  assert.equal(post.uploadAt,uploadAt);
  assert.equal(post.scheduledAt,undefined);
  const conflict=await start({...input,uploadAt:new Date(+new Date(uploadAt)+60000).toISOString()}).expect(409);
  assert.equal(conflict.body.error.details.uploadAt,uploadAt);
  const immediate=payload(await ready());
  await start(immediate).expect(202);
  assert.equal((await start({...immediate,uploadAt}).expect(409)).body.error.details.uploadAt,null);
  const range=new URLSearchParams({from:new Date().toISOString(),to:new Date(+new Date(uploadAt)+3600000).toISOString()});
  const calendar=headers=>requestApi().get('/api/social/posts?'+range).set(headers).expect(200);
  assert.ok((await calendar(auth)).body.posts.some(row=>row.id===post.id));
  assert.deepEqual((await calendar(foreign)).body.posts,[]);
  let inserts=0;
  const youtube=createYouTube(async (_url,options)=>{
    if (options.method==='POST') {
      inserts++;
      assert.equal(JSON.parse(options.body).status.privacyStatus,'private');
      return new Response(null,{headers:{Location:session}});
    }
    return Response.json(remote,{status:201});
  });
  const jobs=[];
  const queue={add:async (_name,data)=>jobs.push(data)};
  const before=()=>new Date(+new Date(uploadAt)-1);
  await dispatchPublish(queue,before);
  assert.ok(!jobs.some(row=>row.postId===post.id));
  await processPublish(workerJob(post),{youtube,now:before});
  assert.equal((await postRow(post)).attempts,0);
  const after=()=>new Date(+new Date(uploadAt)+3600000);
  await dispatchPublish(queue,after);
  const delivery=jobs.find(row=>row.postId===post.id);
  assert.ok(delivery);
  await Promise.all([processPublish({data:delivery},{youtube,now:after}),processPublish({data:delivery},{youtube,now:after})]);
  const completed=await postRow(post);
  assert.equal(inserts,1);
  assert.equal(completed.status,'private_review');
  assert.equal(completed.visibility,'private');
  assert.equal(await Post.countDocuments({userId:owner.id,shortId:input.shortId}),1);
  // A separate T17 confirmation can still schedule release after private review.
  const publishAt=new Date(+after()+3600000).toISOString();
  await requestApi().post('/api/social/posts/'+post.id+'/visibility').set(auth)
    .send({action:'schedule',publishAt,confirm:true,checklist}).expect(202);
  await processPublish(workerJob(post,2),{now:after,youtube:{
    getStatus:async()=>remote,updateVisibility:async()=>({...remote,status:{privacyStatus:'private',publishAt}}),
  }});
  assert.equal((await postRow(post)).status,'scheduled');
});

test('delayed private upload refuses altered public intent and rechecks source permission at execution',async()=>{
  const uploadAt=new Date(Date.now()+3600000).toISOString();
  const now=()=>new Date(uploadAt);
  const youtube=createYouTube(async()=>{assert.fail('No provider request may run');});
  for (const mutation of [{visibility:'public'},{action:'public',remoteId:remote.id},null]) {
    const {body:{post}}=await start({...payload(await ready()),uploadAt}).expect(202);
    const scope={userId:owner.id,videoId:video.id};
    if (mutation) await Post.updateOne({userId:owner.id,_id:post.id},mutation);
    else await PermissionRecord.updateOne(scope,{type:'none'});
    try {
      await processPublish(workerJob(post),{youtube,now});
      const failed=await postRow(post);
      assert.equal(failed.status,'failed');
      assert.equal(failed.error,mutation ? 'PRIVATE_UPLOAD_INTENT_REQUIRED' : 'SOURCE_PERMISSION_REQUIRED');
    } finally { if (!mutation) await PermissionRecord.updateOne(scope,{type:'licensed'}); }
  }
});

test('OAuth callback rejects denial and replay, connect and disconnect revoke locally first against mocked Google', async t => {
  const calls=[];
  const native=globalThis.fetch;
  t.mock.method(globalThis,'fetch',async (url,options) => {
    const uri=String(url);
    if (uri==='https://oauth2.googleapis.com/token') {
      calls.push('exchange');
      assert.ok(options.body.get('code_verifier'));
      return Response.json({access_token:'mock-access',refresh_token:'mock-refresh',expires_in:3600,scope});
    }
    if (uri.startsWith('https://www.googleapis.com/youtube/v3/channels?')) {
      return Response.json({items:[{id:'UC'+'y'.repeat(22),snippet:{title:'Mock callback'}}]});
    }
    if (uri==='https://oauth2.googleapis.com/revoke') {
      calls.push('revoke');
      const revoked=await SocialAccount.findOne({userId:owner.id,externalId:'UC'+'y'.repeat(22)}).select('+refreshTokenEnc');
      assert.equal(revoked.status,'disconnected');
      assert.equal(revoked.refreshTokenEnc,undefined);
      return new Response(null,{status:200});
    }
    assert.match(uri,/^http:\/\/127\.0\.0\.1:/);
    return native(url,options);
  });
  async function begin() {
    const res=await requestApi().post('/api/social/connect/youtube').set(auth).expect(200);
    return {state:new URL(res.body.url).searchParams.get('state'),cookie:res.headers['set-cookie'][0].split(';')[0]};
  }
  const callback=(flow,params)=>requestApi().get('/api/social/callback/youtube').set('Cookie',flow.cookie)
    .query({state:flow.state,...params}).expect(303);
  const denied=await begin();
  assert.match((await callback(denied,{error:'access_denied'})).headers.location,/connection=denied$/);
  assert.match((await callback(denied,{code:'unused'})).headers.location,/connection=failed$/);
  const allowed=await begin();
  assert.match((await callback(allowed,{code:'mock-code'})).headers.location,/connection=connected$/);
  assert.match((await callback(allowed,{code:'replay'})).headers.location,/connection=failed$/);
  const {accounts}= (await requestApi().get('/api/social/accounts').set(auth).expect(200)).body;
  const connected=accounts.find(row=>row.displayName==='Mock callback');
  assert.ok(connected);
  assert.ok(!Object.keys(connected).some(key=>/token/i.test(key)));
  await requestApi().delete('/api/social/accounts/'+connected.id).set(foreign).expect(404);
  await requestApi().delete('/api/social/accounts/'+connected.id).set(auth).expect(200,{revoked:true});
  assert.deepEqual(calls,['exchange','revoke']);
});

test('checklist, attribution, source permission, parallel idempotency and owner-scoped package are enforced', async () => {
  const short=await ready(),input=payload(short);
  await start(input,foreign).expect(409);
  await start({...input,checklist:{...checklist,rights:false}}).expect(400);
  const responses=await Promise.all([start(input).expect(202),start(input).expect(202)]);
  assert.equal(responses[0].body.post.id,responses[1].body.post.id);
  const saved=await postRow(responses[0].body.post);
  assert.match(saved.description,/Source: Fixture studio/);
  const body={...metadata,seconds:.2,template:'clutch',thumbnailTitle:'Fixture'};
  const url='/api/social/shorts/'+short.id+'/package/';
  await requestApi().post(url+'manifest').set(foreign).send(body).expect(404);
  const manifest=(await requestApi().post(url+'manifest').set(auth).send(body).expect(200)).body;
  assert.deepEqual(manifest.files,['video.mp4','metadata.json','thumbnail.png','youtube.txt',
    'tiktok.txt','instagram.txt','facebook.txt']);
  assert.match(manifest.copies['youtube.txt'],/Source: Fixture studio/);
  const metadataResult=await requestApi().post(url+'metadata.json').set(auth).send(body).expect(200);
  assert.equal(metadataResult.body.attribution,'Source: Fixture studio');
  for (const part of ['youtube.txt','tiktok.txt','instagram.txt','facebook.txt']) {
    await requestApi().post(url+part).set(auth).send(body).expect(200,/Fixture studio/);
  }
  const png=(await binaryPost(url+'thumbnail.png',body).expect(200)).body;
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[1280,720]);
  const mp4=await binaryPost(url+'video.mp4',body).expect(200);
  assert.equal(mp4.body.subarray(4,8).toString(),'ftyp');
  const gate={userId:owner.id,videoId:video.id};
  await PermissionRecord.updateOne(gate,{type:'none'});
  try {
    let calls=0;
    const youtube={begin:async()=>{calls++;}};
    await processPublish(workerJob(responses[0].body.post),{youtube});
    assert.equal(calls,0);
    assert.equal((await postRow(saved)).error,'SOURCE_PERMISSION_REQUIRED');
    await start(input).expect(403);
  } finally { await PermissionRecord.updateOne(gate,{type:'licensed'}); }
});

test('a lost final upload response cannot start another insert, even after worker restart', async () => {
  const short=await ready();
  const {body:{post}}=await start(payload(short)).expect(202);
  let inserts=0, duringDispatch;
  const youtube=createYouTube(async (_url,options)=>{
    if (options.method==='POST') {
      inserts++;
      duringDispatch = await beginDeletion(owner.id);
      assert.equal(JSON.parse(options.body).status.privacyStatus,'private');
      return new Response(null,{headers:{Location:session}});
    }
    throw new Error('Mock final response lost');
  });
  await Promise.all([processPublish(workerJob(post),{youtube}),processPublish(workerJob(post),{youtube})]);
  await processPublish(workerJob(post),{youtube});
  const saved=await postRow(post);
  assert.ok(await User.exists({_id:owner.id,'accountOperations.kind':'publish:'+post.id+':1'}));
  assert.equal(duringDispatch,false);
  assert.equal(await beginDeletion(owner.id),false);
  assert.equal(saved.status,'needs_review');
  assert.equal(saved.remoteId,undefined);
  assert.ok(saved.sessionEnc && !saved.sessionEnc.includes('upload_id'));
  assert.equal(saved.uploadRetry,undefined);
  assert.equal((await retry(post).expect(409)).body.error.code,'UPLOAD_RETRY_UNAVAILABLE');
  assert.equal((await start(payload(short)).expect(202)).body.post.canRetry,false);
  assert.equal((await postRow(post)).delivery,1);
  assert.equal(inserts,1);
  const jobs=[];
  await dispatchPublish({add:async(name,data)=>jobs.push({name,data})});
  assert.ok(!jobs.some(job=>job.data.postId===post.id));
});

test('a definite pre-session rejection retries once on the same owned private Post',async()=>{
  const input=payload(await ready());
  const {body:{post}}=await start(input).expect(202);
  let starts=0,transfers=0;
  const youtube=createYouTube(async (_url,options)=>{
    if (options.method==='POST') {
      const requestBody=JSON.parse(options.body);
      assert.equal(requestBody.status.privacyStatus,'private');
      assert.equal(requestBody.snippet.title,input.title);
      if (++starts===1) return Response.json({error:{errors:[{reason:'quotaExceeded'}]}},{status:403});
      return new Response(null,{headers:{Location:session}});
    }
    transfers++;
    return Response.json(remote,{status:201});
  });
  await processPublish(workerJob(post),{youtube});
  const failed=await postRow(post);
  assert.equal(failed.status,'failed');
  assert.equal(failed.error,'YOUTUBE_QUOTA');
  assert.equal(failed.uploadRetry,'restart');
  assert.equal(failed.sessionEnc,undefined);
  assert.equal(failed.remoteId,undefined);
  assert.equal(transfers,0);
  await retry(post,foreign).expect(404);
  const repeated=(await start({...input,title:'Do not replace the snapshot'}).expect(202)).body.post;
  assert.equal(repeated.canRetry,true);
  assert.equal(repeated.id,post.id);
  const responses=await Promise.all([retry(post),retry(post)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[202,409]);
  assert.equal(responses.find(r=>r.status===202).body.post.canRetry,false);
  const queued=await postRow(post);
  assert.equal(queued.id,post.id);
  assert.equal(queued.delivery,2);
  assert.equal(queued.attempts,0);
  assert.deepEqual(queued.renderIdentity,failed.renderIdentity);
  for (const field of ['userId','shortId','socialAccountId','channelId','idempotencyKey','title','description',
    'hashtags','checklist','visibility','madeForKids','synthetic','paidPromotion']) {
    assert.deepEqual(queued.get(field),failed.get(field));
  }
  assert.equal(await Post.countDocuments({userId:owner.id,shortId:input.shortId}),1);
  await processPublish(workerJob(post),{youtube}); // Old delivery is fenced out.
  assert.equal(starts,1);
  await processPublish(workerJob(post,2),{youtube});
  assert.equal(starts,2);
  assert.equal(transfers,1);
  const complete=await postRow(post);
  assert.equal(complete.status,'private_review');
  assert.equal(complete.remoteId,remote.id);
  assert.equal((await retry(post).expect(409)).body.error.code,'UPLOAD_RETRY_UNAVAILABLE');
  assert.equal((await postRow(post)).delivery,2);
});

test('manual retry preserves the encrypted session and resumes only at the probed offset',async()=>{
  const {body:{post}}=await start(payload(await ready())).expect(202);
  const calls=[];
  const youtube=createYouTube(async (_url,options)=>{
    if (options.method==='POST') {
      calls.push('insert');
      return new Response(null,{headers:{Location:session}});
    }
    if (options.headers['Content-Length']==='0') {
      calls.push('probe');
      return new Response(null,{status:308,headers:{Range:'bytes=0-7'}});
    }
    const start=Number(/^bytes (\d+)/.exec(options.headers['Content-Range'])[1]);
    if (calls.length===1) {
      calls.push('rejected bytes '+start);
      return new Response(null,{status:401});
    }
    calls.push('bytes '+start);
    return Response.json(remote,{status:201});
  });
  await processPublish(workerJob(post),{youtube});
  const failed=await postRow(post);
  assert.equal(failed.status,'failed');
  assert.equal(failed.uploadRetry,'resume');
  assert.ok(failed.sessionEnc);
  const result=(await retry(post).expect(202)).body.post;
  assert.ok(!Object.hasOwn(result,'sessionEnc'));
  assert.equal((await postRow(post)).sessionEnc,failed.sessionEnc);
  await processPublish(workerJob(post,2),{youtube});
  assert.deepEqual(calls,['insert','rejected bytes 0','probe','bytes 8']);
  assert.equal((await postRow(post)).status,'private_review');
});

test('transient interruption resumes from a confirmed offset and private upload requires explicit later schedule',async()=>{
  const short=await ready();
  const {body:{post}}=await start(payload(short)).expect(202);
  let inserts=0,chunks=0;
  const youtube={
    begin:async()=>{inserts++;return session;},
    probe:async()=>({next:8}),
    publish:async (_url,_token,{offset})=>{
      if (++chunks===1) throw transient();
      assert.equal(offset,8);
      return {video:{id:remote.id,privacy:'private',channelId}};
    },
  };
  await processPublish(workerJob(post),{youtube});
  assert.equal((await postRow(post)).status,'queued');
  await processPublish(workerJob(post),{youtube});
  assert.equal(chunks,1);
  // Simulate delivery after the dispatch backoff.
  await Post.updateOne({userId:owner.id,_id:post.id},{nextAttemptAt:new Date(0)});
  await processPublish(workerJob(post),{youtube});
  assert.equal(inserts,1);
  assert.equal((await postRow(post)).status,'private_review');
  const url='/api/social/posts/'+post.id+'/visibility';
  await requestApi().post(url).set(foreign).send({action:'public',confirm:true,checklist}).expect(404);
  await requestApi().post(url).set(auth).send({action:'public',confirm:false,checklist}).expect(400);
  await requestApi().post(url).set(auth).send({action:'schedule',publishAt:new Date(0).toISOString(),confirm:true,checklist}).expect(400);
  const future=new Date(Date.now()+3600000).toISOString();
  await requestApi().post(url).set(auth).send({action:'schedule',publishAt:future,confirm:true,checklist}).expect(202);
  const update={getStatus:async()=>remote,updateVisibility:async()=>{throw unknown();}};
  await processPublish(workerJob(post,2),{youtube:update});
  const uncertain=await postRow(post);
  assert.equal(uncertain.status,'needs_review');
  assert.equal(uncertain.remoteId,remote.id);
  assert.equal(uncertain.visibility,'private');
  const activity=(await requestApi().get('/api/dashboard/activity').set(auth).expect(200)).body.activity;
  assert.ok(activity.some(row=>row.refId===post.id&&row.state==='youtube.schedule_confirmed'));
  assert.deepEqual((await requestApi().get('/api/dashboard/activity').set(foreign).expect(200)).body.activity,[]);
});

test('mock-confirmed schedules persist only after remote confirmation and stale schedules never update',async()=>{
  for (const stale of [false,true]) {
    const {body:{post}}=await start(payload(await ready())).expect(202);
    const key={userId:owner.id,_id:post.id};
    await Post.updateOne(key,{status:'private_review',remoteId:remote.id});
    const when=new Date(Date.now()+3600000).toISOString();
    await requestApi().post('/api/social/posts/'+post.id+'/visibility').set(auth)
      .send({action:'schedule',confirm:true,checklist,publishAt:when}).expect(202);
    if (stale) await Post.updateOne(key,{scheduledAt:new Date(0)});
    let writes=0;
    await processPublish(workerJob(post,2),{youtube:{
      getStatus:async()=>remote,updateVisibility:async(video,_token,publishAt)=>{
        writes++;
        assert.equal(publishAt,when);
        return {...video,status:{privacyStatus:'private',publishAt}};
      },
    }});
    assert.equal(writes,stale?0:1);
    const current=await postRow(post);
    assert.equal(current.status,stale?'private_review':'scheduled');
    assert.equal(current.visibility,'private');
  }
});

test('owner-scoped publish SSE contains the post only for its owner',async()=>{
  const {body:{post}}=await start(payload(await ready())).expect(202);
  async function event(headers) {
    const {body:{ticket}}=await requestApi().post('/api/events/ticket').set(headers).expect(200);
    const server=app.listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));
    const abort=new AbortController();
    try {
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/events?publish=1&ticket='+ticket,
        {signal:abort.signal});
      const {value}=await response.body.getReader().read();
      const raw=Buffer.from(value).toString();
      assert.match(raw,/^event: publish/);
      return JSON.parse(raw.split('data: ')[1]);
    } finally { abort.abort();server.closeAllConnections();await new Promise(resolve=>server.close(resolve)); }
  }
  assert.ok((await event(auth)).some(row=>row.id===post.id));
  assert.deepEqual(await event(foreign),[]);
});

test('expired sessions, stale claims and revoked credentials do not initiate a new upload',async()=>{
  const {body:{post}}=await start(payload(await ready())).expect(202);
  const filter={userId:owner.id,_id:post.id};
  await Post.updateOne(filter,{sessionEnc:tokenCrypto().seal(session,owner.id,post.id,'upload-session')});
  let inserts=0;
  const youtube={begin:async()=>{inserts++;},probe:async()=>{throw unknown();}};
  await processPublish(workerJob(post),{youtube});
  assert.equal((await postRow(post)).status,'needs_review');
  const {body:{post:stale}}=await start(payload(await ready())).expect(202);
  await Post.updateOne({userId:owner.id,_id:stale.id},{status:'uploading',claim:'stale',claimUntil:new Date(0)});
  await dispatchPublish({add:async()=>{}});
  await processPublish(workerJob(stale),{youtube});
  assert.equal((await postRow(stale)).status,'needs_review');
  const expired=await connectedAccount(owner.id,account.id);
  expired.expiresAt=new Date(0);
  await assert.rejects(accessToken(expired,{refresh:async()=>{throw transient();}}),{code:'YOUTUBE_TEMPORARY'});
  assert.equal(inserts,0);
});
