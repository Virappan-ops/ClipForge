import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import mongoose from 'mongoose';
import test from 'node:test';
import request from 'supertest';

process.env.ENHANCED_ANALYSIS_PER_DAY='1';
const {app}=await import('../src/app.js');
const {User}=await import('../src/models/user.js');
const {Video,AnalysisRun}=await import('../src/models/media.js');
const {signAccessToken}=await import('../src/modules/auth/auth.tokens.js');
const {mediaRoot}=await import('../src/modules/videos/videos.storage.js');

test('real analysis routes enforce daily starts and retries without blocking Standard or another owner',async t=>{
  const uri=new URL(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017');
  uri.pathname='/analysis_budget_'+randomUUID().replaceAll('-','');
  await mongoose.connect(uri.href,{serverSelectionTimeoutMS:3000});
  t.after(async()=>{await mongoose.connection.dropDatabase();await mongoose.disconnect();});
  const [a,b]=await User.create(['a','b'].map(name=>({email:name+'@quota.test',name,passwordHash:'fixture'})));
  const videos=await Video.create([a,a,a,b].map(owner=>({userId:owner._id,title:'Fixture',sourceType:'upload',
    proxyPath:path.join(mediaRoot,'fixture.mp4'),audioPath:path.join(mediaRoot,'fixture.wav')})));
  const tokenA=await signAccessToken(a._id),tokenB=await signAccessToken(b._id);
  const start=(video,token,body)=>request(app).post('/api/videos/'+video.id+'/analyze').set('Authorization','Bearer '+token).send(body);
  const raced=await Promise.all(videos.slice(0,2).map(video=>start(video,tokenA,{mode:'enhanced',provider:'gemini'})));
  assert.deepEqual(raced.map(r=>r.status).sort(),[202,429]);
  const accepted=raced.findIndex(r=>r.status===202);
  const first=raced[accepted];
  assert.equal(await AnalysisRun.countDocuments({userId:a._id}),1);
  await AnalysisRun.updateOne({_id:first.body.analysis.id,userId:a._id},{$set:{status:'failed'}});
  await start(videos[accepted],tokenA,{retryRunId:first.body.analysis.id}).expect(429);
  assert.equal((await AnalysisRun.findById(first.body.analysis.id)).status,'failed');
  await start(videos[2],tokenA,{mode:'standard'}).expect(202);
  await start(videos[3],tokenB,{mode:'enhanced',provider:'gemini'}).expect(202);
  await start(videos[3],tokenA,{mode:'standard'}).expect(404);
});
