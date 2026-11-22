import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { before, after } from 'node:test';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import request from 'supertest';

const database = 'clipforge_shorts_test_' + randomUUID().replaceAll('-', '');
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/' + database;
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();
const { app } = await import('../src/app.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { AnalysisRun, SignalSet, Transcript, Video, Moment } = await import('../src/models/media.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { User } = await import('../src/models/user.js');
const { BrandKit } = await import('../src/models/brand.js');
const { Short, Edit } = await import('../src/models/shorts.js');
const { shortEdl } = await import('../src/modules/shorts/edl.js');
const { dispatchRenders, processRender } = await import('../src/jobs/renderWorker.js');
const { originalPath, attemptPath, renderArguments, renderMedia, verifyOutput } = await import('../src/modules/shorts/shorts.media.js');

let directory, sourceRoot, paths, owner, outsider;
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'clipforge-shorts-'));
  sourceRoot = path.join(directory, 'uploads');
  paths = { root: path.join(directory, 'renders') };
  await mkdir(sourceRoot);
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await Promise.all([Short.init(), Edit.init()]);
  [owner, outsider] = await User.create(['a','b'].map(name => ({ name, email: name+'@example.test', passwordHash: 'test' })));
});
after(async () => {
  try { if (mongoose.connection.name === database) await mongoose.connection.dropDatabase(); }
  finally { await mongoose.disconnect(); if (directory) await rm(directory, { recursive: true, force: true }); }
});
const metadata = { format: { duration: '5' }, streams: [
  { codec_type: 'video', index: 0, duration: '5' }, { codec_type: 'audio', index: 1 },
] };
const valid = { format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' }, streams: [{ codec_type: 'video', codec_name: 'h264', avg_frame_rate: '30/1', width: 1080, height: 1920, duration: '1' },
  { codec_type: 'audio', codec_name: 'aac', duration: '1' }] };
const edl = { layout: 'gameplay_full', start: 1, end: 2 };
const commandEdl = (changes = {}) => shortEdl({ videoId: 'a'.repeat(24), momentId: 'b'.repeat(24),
  ...edl, ...changes }, 200);
async function fixture(state = 'confirmed') {
  const filePath = path.join(sourceRoot,randomUUID()+'.mp4');
  await writeFile(filePath,'synthetic placeholder');
  const video = await Video.create({ userId: owner._id, title: 'Synthetic', sourceType: 'upload', filePath,
    meta: { duration: 200 }, proxyPath: path.join(sourceRoot,'never-render-proxy.mp4') });
  const moment = await Moment.create({ userId: owner._id, videoId: video._id, state, start: 1, end: 2 });
  const auth = { Authorization: 'Bearer ' + await signAccessToken(owner._id) };
  const foreign = { Authorization: 'Bearer ' + await signAccessToken(outsider._id) };
  const url = '/api/moments/' + moment.id + '/shorts';
  return { auth, foreign, url, moment, video };
}

test('Create Short validates proxy-tail bounds and links one consistent draft and Edit', async t => {
  const execute = promisify(execFile);
  async function sample(name, fps, frames) {
    const file = path.join(directory, name);
    await execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=size=16x16:rate=${fps}`,
      '-frames:v', String(frames), '-c:v', 'libx264', '-threads', '1', file], { timeout: 15000 });
    return file;
  }
  const original = await sample('boundary-original.mp4', 50, 754);
  const proxy = await sample('boundary-proxy.mp4', 30, 454);
  await mkdir(mediaRoot, { recursive: true });
  const originalDuration = 15.08;
  const proxyEnd = 15.133333;
  const hash = 'a'.repeat(64);

  async function boundaryFixture(testContext, {
    start = 0, end = proxyEnd, words = [], verified = true, storedDuration = originalDuration,
  } = {}) {
    const { auth, video, moment, url } = await fixture();
    const filePath = path.join(mediaRoot, randomUUID() + '.mp4');
    const proxyPath = path.join(mediaRoot, `${video.id}-${hash.slice(0, 16)}-proxy.mp4`);
    testContext.after(async () => {
      await Promise.all([filePath, proxyPath].map(file => rm(file, { force: true })));
    });
    await Promise.all([copyFile(original, filePath), copyFile(proxy, proxyPath)]);
    const scope = { userId: owner.id, videoId: video.id };
    await Video.updateOne({ userId: scope.userId, _id: scope.videoId }, {
      filePath, proxyPath, 'meta.duration': storedDuration, ingest: { source: { sha256: hash }, proxyHash: hash },
    });
    const run = await AnalysisRun.create({ ...scope, params: { source: {
      hash: verified ? hash : 'b'.repeat(64), proxy: 'uploads/' + path.basename(proxyPath),
    } } });
    await Promise.all([
      Moment.updateOne({ ...scope, _id: moment.id }, { start, end, analysisRunId: run._id }),
      SignalSet.create({ ...scope, analysisRunId: run._id, artifact: { duration: 454 / 30 } }),
      Transcript.create({ ...scope, analysisRunId: run._id, chunkIndex: 0, words }),
    ]);
    return { scope, condition: { ...scope, momentId: moment.id }, moment,
      create: () => request(app).post(url).set(auth).send({}) };
  }

  for (const repair of [false, true]) {
    await t.test(repair ? 'repairs the same unlinked draft' : 'accepts a 53.333 ms proxy-tail overrun', async sub => {
      const { scope, condition, moment, create } = await boundaryFixture(sub, repair ? {} : { storedDuration: 16 });
      const draft = repair && await Short.create({ ...condition, status: 'draft', layout: 'gameplay_full',
        delivery: 0, attempt: 0, sourceStart: 0, sourceEnd: proxyEnd, duration: proxyEnd });
      const responses = await Promise.all([create().expect(201), create().expect(201)]);
      const row = await Short.findOne(condition).lean();
      if (repair) assert.equal(String(row._id), draft.id);
      const edits = await Edit.find({ userId: scope.userId, shortId: row._id }).lean();
      assert.equal(await Short.countDocuments(condition), 1);
      assert.equal(edits.length, 1);
      assert.equal(String(row.editId), String(edits[0]._id));
      const clip = edits[0].edl.tracks[0].items[0];
      assert.deepEqual([row.sourceStart, row.sourceEnd, row.duration], [0, originalDuration, originalDuration]);
      assert.deepEqual([clip.in, clip.out, clip.duration, edits[0].edl.duration, edits[0].edl.assets[0].duration],
        [0, originalDuration, originalDuration, originalDuration, originalDuration]);
      for (const response of responses) {
        assert.equal(response.body.short.id, String(row._id));
        assert.equal(response.body.short.editId, String(row.editId));
      }
      const retry = await create().expect(201);
      assert.deepEqual(retry.body, responses[0].body);
      assert.equal((await Moment.findOne({ ...scope, _id: moment.id })).end, proxyEnd);
    });
  }

  for (const [name, options] of [
    ['materially out-of-range end', { end: 15.5 }],
    ['reversed interval', { start: 16 }],
    ['word crosses the adjusted endpoint', { words: [{ w: 'word', s: 15.07, e: 15.1 }] }],
    ['adjusted duration below 15 seconds', { start: 0.1 }],
    ['proxy identity cannot be verified', { verified: false }],
  ]) {
    await t.test(`${name} returns INVALID_RANGE without writes`, async sub => {
      const { condition, scope, create } = await boundaryFixture(sub, options);
      const count = await Edit.countDocuments({ userId: scope.userId });
      assert.equal((await create().expect(409)).body.error.code, 'INVALID_RANGE');
      assert.equal(await Short.countDocuments(condition), 0);
      assert.equal(await Edit.countDocuments({ userId: scope.userId }), count);
    });
  }
});

async function approved() {
  const { auth, url, video } = await fixture();
  const { body: { short } } = await request(app).post(url).set(auth).send({}).expect(201);
  await request(app).post('/api/shorts/'+short.id+'/approve').set(auth).send({ delivery: 0 }).expect(200);
  return { auth, video, id: short.id, job: { data: { shortId: short.id, userId: owner.id, attempt: 1, delivery: 1 } } };
}

async function exportFixture() {
  const { auth, foreign, url } = await fixture();
  const { body: { short } } = await request(app).post(url).set(auth).send({}).expect(201);
  const endpoint = '/api/edits/' + short.editId;
  const initial = (await request(app).get(endpoint).set(auth)).body;
  const start = (revision = 1, headers = auth) => request(app).post(endpoint+'/render')
    .set(headers).set('If-Match', '"'+revision+'"');
  const put = () => request(app).put(endpoint).set(auth).set('If-Match','"1"').send({ edl: initial.edl });
  return { short, endpoint, auth, foreign, start, put, scope: { userId: owner.id, _id: short.id } };
}

test('an interrupted export claim fences saves, approval and concurrent starts until offline recovery', async t => {
  const { start, put, short, endpoint, auth, scope } = await exportFixture();
  const read = t.mock.method(Edit, 'findOne', () => { throw new Error('simulated interruption after claim'); });
  await start().expect(500);
  read.mock.restore();
  const held = await Short.findOne(scope).lean();
  assert.ok(held.exportStartToken);
  await put().expect(409);
  await request(app).post('/api/shorts/'+short.id+'/approve').set(auth).send({delivery:0}).expect(409);
  assert.equal((await start().expect(409)).body.error.code, 'EXPORT_START_IN_PROGRESS');
  assert.equal((await request(app).get(endpoint).set(auth)).body.version, 1);
  const current = await Short.findOne(scope).lean();
  assert.equal(current.exportStartToken, held.exportStartToken);
  assert.equal(current.delivery, 0);
});

test('an active save fences export until the same release write mirrors the committed revision', async t => {
  const { start, put, scope } = await exportFixture();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const write = Edit.findOneAndUpdate.bind(Edit);
  t.mock.method(Edit, 'findOneAndUpdate', (...args) => ({ lean: async () => {
    entered.resolve();
    await resume.promise;
    return write(...args).lean();
  } }));
  const saving = put().expect(200).then(r => r.body);
  await entered.promise;
  try {
    assert.equal((await start().expect(409)).body.error.code, 'EDIT_SAVE_PENDING');
    assert.equal((await Short.findOne(scope)).exportStartToken, undefined);
  } finally { resume.resolve(); }
  assert.equal((await saving).editRevision, 2);
  assert.equal((await start().expect(409)).body.error.code, 'REVISION_CHANGED');
  await start(2).expect(202);
});

test('a live export holds the saved revision through finalization and prevents a concurrent save', async t => {
  const { start, put, scope } = await exportFixture();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const read = Moment.exists.bind(Moment);
  t.mock.method(Moment, 'exists', async filter => {
    entered.resolve();
    await resume.promise;
    return read(filter);
  });
  const starting = start().expect(202).then(r => r.body);
  await entered.promise;
  try {
    assert.equal((await put().expect(409)).body.error.code,'EXPORT_START_IN_PROGRESS');
    assert.equal((await start().expect(409)).body.error.code,'EXPORT_START_IN_PROGRESS');
    const row = await Short.findOne(scope);
    assert.equal(row.editSave,undefined);
    assert.equal((await Edit.findOne({userId:owner.id,_id:row.editId})).version,1);
  } finally { resume.resolve(); }
  assert.equal((await starting).delivery,1);
});

test('loss of the final write acknowledgement replays one delivery and one effective queue job', async t => {
  const { start, short } = await exportFixture();
  const write = Short.findOneAndUpdate.bind(Short);
  const mock = t.mock.method(Short,'findOneAndUpdate',(...args) => ({ lean: async () => {
    const result = await write(...args).lean();
    if (args[1].$inc?.delivery) throw new Error('simulated lost acknowledgement after finalization');
    return result;
  } }));
  await start().expect(500);
  mock.mock.restore();
  const jobs = new Set();
  const queue = {
    getJobState: async id => jobs.has(id) ? 'waiting' : 'unknown',
    add: async (_name,_data,options) => {
      assert.equal(jobs.has(options.jobId),false);
      jobs.add(options.jobId);
    },
  };
  await dispatchRenders(queue);
  assert.equal((await start().expect(202)).body.delivery,1);
  await dispatchRenders(queue);
  assert.deepEqual([...jobs].filter(id => id.includes(short.id)),['render-'+short.id+'-v1-1-1']);
});

test('accepted revision survives concurrent starts and leftover token with one delivery', async () => {
  const { start, scope, foreign, endpoint } = await exportFixture();
  await start(1,foreign).expect(404);
  await request(app).get(endpoint+'/render-status').set(foreign).expect(404);
  const results = await Promise.all([start(), start()]);
  assert.ok(results.some(r => r.status === 202));
  assert.ok(results.every(r => [202,409].includes(r.status)));
  const token = randomUUID();
  await Short.updateOne(scope, { exportStartToken: token });
  const before = await Short.findOne(scope).lean();
  assert.equal((await start().expect(202)).body.delivery, 1);
  assert.deepEqual(await Short.findOne(scope).lean(), before);
  await start(2).expect(409);
});

test('legacy draft needs a fresh save and displaced progress cannot overwrite a newer delivery or ready state', async () => {
  const { start, put, scope } = await exportFixture();
  await Short.updateOne(scope, { $unset: { editRevision: 1 } });
  assert.equal((await start().expect(409)).body.error.code, 'SAVE_REQUIRED');
  await put().expect(200);
  await start(2).expect(202);
  const { recordRenderProgress } = await import('../src/jobs/renderWorker.js');
  const old = { ...scope, delivery: 1, attempt: 1 };
  const token = randomUUID();
  await Short.updateOne(scope, { delivery: 2, attempt: 1, status:'rendering', attemptToken:token });
  assert.equal((await recordRenderProgress(old,token,90)).matchedCount,0);
  assert.equal((await recordRenderProgress({...old,delivery:2},randomUUID(),90)).matchedCount,0);
  await Short.updateOne(scope,{ status:'ready', renderPercent:100 });
  assert.equal((await recordRenderProgress({...old,delivery:2},token,110)).matchedCount,0);
  assert.equal((await Short.findOne(scope)).renderPercent,100);
});

test('caption edits pin an owned transcript across save and render and reject changed words before execution', async () => {
  const { auth, foreign, url, video } = await fixture();
  const { body: { short } } = await request(app).post(url).set(auth).send({}).expect(201);
  const userId = owner.id, videoId = video.id;
  async function transcript(w) {
    const run = await AnalysisRun.create({userId,videoId,stages:[{name:'transcribe',status:'completed'}]});
    const chunk = await Transcript.create({userId,videoId,analysisRunId:run._id,chunkIndex:0,words:[{w,s:1,e:1.5,c:1}]});
    return {run,chunk};
  }
  const {run,chunk} = await transcript('original');
  const endpoint = '/api/edits/'+short.editId;
  await request(app).get(endpoint+'/caption-transcript').set(foreign).expect(404);
  const {body: {source,transcriptDigest}} = await request(app).get(endpoint+'/caption-transcript').set(auth).expect(200);
  assert.equal(source,run.id);
  const {body: {edl}} = await request(app).get(endpoint).set(auth).expect(200);
  edl.captions = {source,transcriptDigest,offset:0,presetId:'classic-v1',
    wordOverrides:[{key:'0:0',w:'edited',s:1.1,e:1.4}]};
  const save = (revision,doc) => request(app).put(endpoint).set(auth).set('If-Match','"'+revision+'"').send({edl:doc});
  const invalid = {...edl,captions:{...edl.captions,transcriptDigest:'a'.repeat(64)}};
  const fail = await save(1,invalid).expect(422);
  assert.equal(fail.body.error.code,'CAPTION_TRANSCRIPT_CHANGED');
  assert.equal((await request(app).get(endpoint).set(auth)).body.version,1);
  await save(1,edl).expect(200);
  await transcript('newer transcript');
  assert.equal((await request(app).get(endpoint+'/caption-transcript').set(auth)).body.source,source);
  assert.deepEqual((await request(app).get(endpoint).set(auth)).body.edl.captions,edl.captions);
  await request(app).post(endpoint+'/render').set(auth).set('If-Match','"2"').expect(202);
  const job = {data:{shortId:short.id,userId,delivery:1,attempt:1}};
  await Transcript.updateOne({userId,videoId,_id:chunk._id},{$set:{'words.0.w':'changed'}});
  let calls = 0;
  await assert.rejects(processRender(job,{paths,render:async () => { calls++; }}),
    {code:'CAPTION_TRANSCRIPT_CHANGED'});
  assert.equal(calls,0);
  assert.deepEqual((await Edit.findOne({userId,_id:short.editId})).edl.captions,edl.captions);
  await Transcript.updateOne({userId,videoId,_id:chunk._id},{$set:{'words.0.w':'original'}});
  await processRender({data:{...job.data,attempt:2}}, {paths, render:async (_video,_edl,_path,_signal,{captionWords}) => {
    calls++;
    assert.deepEqual(captionWords,[{key:'0:0',w:'original',s:1,e:1.5,c:1}]);
  }});
  assert.equal(calls,1);
});

test('editor export accepts watermark bytes and settings atomically and retries use the snapshot', async () => {
  const { auth,foreign,url } = await fixture();
  const { body:{short} } = await request(app).post(url).set(auth).send({}).expect(201);
  const userId = owner.id;
  const old = {pos:'top-right',opacity:.5,scale:.2};
  const kit = await BrandKit.create({userId,name:'Original',logoPng:Buffer.from([10]),hasLogo:true,watermark:old});
  const endpoint = '/api/edits/'+short.editId;
  const edl = (await request(app).get(endpoint).set(auth).expect(200)).body.edl;
  const foreignOwnerKit = await BrandKit.create({userId:outsider.id,name:'Private',logoPng:Buffer.from([20]),watermark:old});
  const put = id => request(app).put(endpoint).set(auth).set('If-Match','"1"').send({edl:{...edl,watermarkKitId:id}});
  await put(foreignOwnerKit.id).expect(404);
  await put(kit.id).expect(200);
  const start = headers => request(app).post(endpoint+'/render').set(headers).set('If-Match','"2"');
  await start(foreign).expect(404);
  const accepted = await start(auth).expect(202);
  assert.ok(!JSON.stringify(accepted.body).includes('renderWatermark'));
  const scope = {userId,_id:short.id,delivery:1,renderRevision:2};
  const row = await Short.findOne(scope).select('+renderWatermark');
  assert.ok(row);
  assert.deepEqual(Buffer.from(row.renderWatermark.png),Buffer.from([10]));
  await BrandKit.updateOne({userId,_id:kit.id},{$set:{logoPng:Buffer.from([30]),
    watermark:{pos:'bottom-left',opacity:.9,scale:.1}}});
  await start(auth).expect(202);
  const observed = [];
  const run = attempt => processRender({data:{userId,shortId:short.id,delivery:1,attempt}},{
    paths,render:async (_v,_e,_d,_s,{watermark}) => {
      const {pos,opacity,scale,png} = watermark;
      observed.push({pos,opacity,scale,png:Buffer.from(png)});
      if (attempt===1) throw new Error('retry fixture');
    },
  });
  await assert.rejects(run(1),/retry fixture/);
  await run(2);
  assert.deepEqual(observed,Array(2).fill({...old,png:Buffer.from([10])}));
});

test('draft Edit API checks owner, linked assets and revision, and serializes concurrent PUTs', async () => {
  const { auth, foreign, url } = await fixture();
  const { body: { short } } = await request(app).post(url).set(auth).send({}).expect(201);
  const endpoint = '/api/edits/' + short.editId;
  const initial = await request(app).get(endpoint).set(auth).expect(200);
  assert.equal(initial.headers.etag, '"1"');
  const { edl } = initial.body;
  const put = (headers, data) => request(app).put(endpoint).set(headers).set('If-Match', '"1"').send({ edl: data });
  await request(app).get(endpoint).set(foreign).expect(404);
  await put(foreign, edl).expect(404);
  await put(auth, { ...edl, duration: -1 }).expect(400);
  await put(auth, { ...edl, assets: [{ ...edl.assets[0], path: 'file:///private' }] }).expect(400);
  const results = await Promise.all([put(auth, edl), put(auth, edl)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200,409]);
  const saved = await request(app).get(endpoint).set(auth).expect(200);
  assert.equal(saved.body.version, 2);
  assert.equal(saved.body.edl.version, 1);
});

test('interrupted save blocks approval/rejection and recovers before or after the Edit CAS', async () => {
  for (const alreadyWritten of [false, true]) {
    const { auth, url } = await fixture();
    const { body: { short } } = await request(app).post(url).set(auth).send({}).expect(201);
    const scope = { userId: owner.id, _id: short.editId, shortId: short.id };
    const { edl } = await Edit.findOne(scope).lean();
    const intent = { token: randomUUID(), version: 1, edl };
    await Short.updateOne({ userId: owner.id, _id: short.id }, { editSave: intent });
    if (alreadyWritten) await Edit.updateOne(scope, { version: 2, lastSaveToken: intent.token });
    for (const action of ['approve','reject']) {
      await request(app).post('/api/shorts/'+short.id+'/'+action).set(auth).send({ delivery: 0 }).expect(409);
    }
    const endpoint = '/api/edits/' + short.editId;
    for (let i = 0; i < 2; i++) assert.equal((await request(app).get(endpoint).set(auth).expect(200)).body.version, 2);
    await request(app).post('/api/shorts/'+short.id+'/approve').set(auth).send({ delivery: 0 }).expect(200);
    await request(app).put(endpoint).set(auth).set('If-Match', '"2"').send({ edl }).expect(409);
    let calls = 0;
    await processRender({ data: { shortId: short.id, userId: owner.id, attempt: 1, delivery: 1 } },
      { paths, render: async () => {
        calls++;
        const locked = await request(app).put(endpoint).set(auth).set('If-Match', '"2"').send({ edl }).expect(409);
        assert.equal(locked.body.error.code, 'EDIT_LOCKED');
      } });
    assert.equal(calls, 1);
  }
});

test('only owned confirmed Moments produce a single resumable Short and versioned Edit', async () => {
  const { auth, foreign, url, moment } = await fixture('suggested');
  await request(app).post(url).set(foreign).send({}).expect(404);
  await request(app).post(url).set(auth).send({}).expect(409);
  await Moment.updateOne({ _id: moment._id, userId: owner._id }, { state: 'rejected' });
  await request(app).post(url).set(auth).send({}).expect(409);
  await Moment.updateOne({ _id: moment._id, userId: owner._id }, { state: 'confirmed' });
  await request(app).post(url).set(auth).send({ layout: 'unknown' }).expect(400);
  const create = () => request(app).post(url).set(auth).send({ layout: 'blur_fill' }).expect(201);
  const [a,b] = await Promise.all([create(),create()]);
  assert.equal(a.body.short.id,b.body.short.id);
  const id = a.body.short.id;
  const edits = await Edit.find({ userId: owner._id, shortId: id }).lean();
  assert.equal(edits.length,1);
  const saved = edits[0].edl;
  assert.deepEqual([saved.tracks[0].items[0].in, saved.tracks[0].items[0].out, saved.layout.preset],[1,2,'blur_fill']);
  assert.deepEqual((await request(app).get('/api/shorts').set(foreign).expect(200)).body.shorts,[]);
  for (const action of ['approve','retry','reject']) {
    await request(app).post('/api/shorts/'+id+'/'+action).set(foreign).send({ delivery: 0 }).expect(404);
  }
  await request(app).get('/api/shorts/'+id+'/file').set(foreign).expect(404);
  await request(app).post('/api/shorts/'+id+'/reject').set(auth).send({ delivery: 0 }).expect(200);
  await request(app).post('/api/shorts/'+id+'/approve').set(auth).send({ delivery: 0 }).expect(409);
});

test('FFmpeg uses bounded original inputs, CPU layouts and normalized trimmed audio or silent AAC', () => {
  for (const layout of ['gameplay_full','blur_fill']) {
    for (const streams of [metadata.streams,metadata.streams.slice(0,1)]) {
      const args = renderArguments('original.mp4',commandEdl({ layout }),{ ...metadata, streams },'attempt.mp4');
      assert.equal(args[args.indexOf('-i')+1],'original.mp4');
      assert.equal(args[args.indexOf('-ss')+1],'1');
      assert.equal(args[args.indexOf('-c:v')+1],'libx264');
      assert.equal(args[args.indexOf('-c:a')+1],'aac');
      assert.equal(args.includes('anullsrc=r=48000:cl=stereo'),streams.length === 1);
      assert.equal(args[args.lastIndexOf('-map')+1],streams.length === 1 ? '1:a:0' : '0:1');
      assert.match(args[args.indexOf('-af')+1], /atrim=duration=1,loudnorm,aresample=48000,apad,atrim=duration=1/);
      assert.equal(args[args.lastIndexOf('-t')+1],'1');
      assert.equal(args[args.indexOf('-filter_complex')+1].includes('gblur'),layout === 'blur_fill');
    }
  }
  assert.throws(() => renderArguments('s',commandEdl({ end: 6 }),metadata,'o'),/timeline/);
});

test('source and destination validation reject traversal, derived files and escaping directories', async () => {
  const { video } = await fixture();
  assert.equal(await originalPath(video,sourceRoot),video.filePath);
  for (const filePath of [video.proxyPath, path.join(directory,randomUUID()+'.mp4'),
    sourceRoot+path.sep+'..'+path.sep+'uploads'+path.sep+path.basename(video.filePath)]) {
    await assert.rejects(originalPath({ filePath },sourceRoot),/original upload/);
  }
  const link = path.join(directory,'linked-renders');
  await symlink(sourceRoot, link, 'junction');
  await assert.rejects(attemptPath({ userId: owner.id, _id: video.id },randomUUID(),{ root: link,create:true }),/Unsafe/);
  await assert.rejects(attemptPath({ userId: '..', _id: video.id },randomUUID(),paths),/identity/);
});

test('output verification checks both stream durations, codecs, dimensions and absence of subtitles', () => {
  verifyOutput(valid,1);
  for (const patch of [{ duration: '1.101' },{ duration: '0.899' },{ duration: 'N/A' }]) {
    for (const index of [0,1]) {
      const data = structuredClone(valid);
      Object.assign(data.streams[index],patch);
      assert.throws(() => verifyOutput(data,1),/verification/);
    }
  }
  for (const [index,patch] of [[0,{ width:720 }],[0,{height:1080}],[0,{codec_name:'vp9'}],[1,{codec_name:'mp3'}]]) {
    const data = structuredClone(valid);
    Object.assign(data.streams[index],patch);
    assert.throws(() => verifyOutput(data,1));
  }
  assert.throws(() => verifyOutput({ ...valid, streams:[...valid.streams,{codec_type:'subtitle'}] },1));
  assert.throws(() => verifyOutput({ ...valid, format: { format_name: 'matroska' } },1));
});

test('repeated approval and retry cannot duplicate delivery; failed output is removed on all three attempts', async () => {
  const { id, auth, job, video } = await approved();
  const calls = new Map();
  const queue = { getJobState: async id => calls.has(id) ? 'waiting' : 'unknown',
    add: async (name,data,options) => {
      assert.equal(name,'render-short'); assert.ok(!calls.has(options.jobId)); calls.set(options.jobId,data);
    } };
  await request(app).post('/api/shorts/'+id+'/approve').set(auth).send({ delivery:0 }).expect(409);
  await dispatchRenders(queue); await dispatchRenders(queue);
  assert.deepEqual([...calls.values()].filter(data => data.shortId === id),[job.data]);
  const execute = async (program,args) => {
    if (program === 'ffmpeg') { await writeFile(args.at(-1),'invalid attempt'); return ''; }
    return JSON.stringify(args.at(-1) === video.filePath ? metadata : { streams:[] });
  };
  const render = (v,e,d,s) => renderMedia(v,e,d,s,{ execute,sourceRoot });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await assert.rejects(processRender({ data:{ ...job.data,attempt } },{ render,paths }),/verification/);
    const row = await Short.findOne({ _id:id,userId:owner._id });
    assert.equal(row.status,'approved'); assert.match(row.renderError,/verification/);
    assert.equal(row.renderPath,undefined);
    assert.deepEqual(await readdir(path.join(paths.root,owner.id,id)),[]);
  }
  const retry = () => request(app).post('/api/shorts/'+id+'/retry').set(auth).send({ delivery:1 });
  assert.deepEqual((await Promise.all([retry(),retry()])).map(r=>r.status).sort(),[200,409]);
  const row = await Short.findOne({ _id:id,userId:owner._id });
  assert.deepEqual([row.delivery,row.attempt],[2,1]);
});

test('a displaced worker cannot publish or remove a successor render', async () => {
  const { id, job } = await approved();
  const key = { _id:id,userId:owner._id };
  let staleFile, successorFile;
  const render = async (_video,_edl,output) => {
    staleFile = output;
    await writeFile(output,'old');
    const token = randomUUID();
    successorFile = await attemptPath(key,token,paths);
    await writeFile(successorFile,'verified successor');
    await Short.updateOne(key,{ status:'ready',attemptToken:token,renderPath:successorFile });
  };
  await assert.rejects(processRender(job,{ render,paths }),/ownership changed/);
  await assert.rejects(access(staleFile),{ code:'ENOENT' });
  await access(successorFile);
  assert.equal((await Short.findOne(key)).renderPath,successorFile);
});

test('successful mocked rendering probes the original then the actual output before ready; replay skips work', async () => {
  const { job,video,id } = await approved();
  const calls = [];
  const execute = async (program,args) => {
    calls.push([program,args.at(-1)]);
    if (program === 'ffmpeg') { await writeFile(args.at(-1),'synthetic bytes'); return ''; }
    return JSON.stringify(args.at(-1) === video.filePath ? metadata : valid);
  };
  const render = (v,e,d,s) => renderMedia(v,e,d,s,{ execute,sourceRoot });
  await processRender(job,{ paths,render });
  await processRender(job,{ paths,render });
  const row = await Short.findOne({ _id:id,userId:owner._id });
  assert.equal(row.status,'ready');
  assert.deepEqual(calls,[['ffprobe',video.filePath],['ffmpeg',row.renderPath],['ffprobe',row.renderPath]]);
});

test('render worker rejects a foreign-owned Moment before rendering canonical and legacy Edits', async t => {
  for (const format of ['canonical', 'legacy']) {
    const { id, job, video } = await approved();
    const short = await Short.findOne({ _id: id, userId: owner._id, status: 'approved' }).orFail();
    const editKey = { _id: short.editId, shortId: short._id, userId: owner._id, version: 1 };
    const edit = await Edit.findOne(editKey).lean().orFail();
    assert.equal(edit.edl.id, String(short.momentId));
    if (format === 'legacy') {
      // Seed the persisted T12 shape directly, as it predates canonical validation.
      const legacy = { version: 1, videoId: video.id, momentId: String(short.momentId),
        start: short.sourceStart, end: short.sourceEnd, layout: short.layout,
        regions: edit.edl.layout.regions, canvas: [1080, 1920], audio: 'loudnorm' };
      assert.equal((await Edit.collection.updateOne(editKey, { $set: { edl: legacy } })).modifiedCount, 1);
    }

    const identity = { _id: short.momentId, videoId: video._id };
    const moved = await Moment.updateOne({ ...identity, userId: owner._id },
      { $set: { userId: outsider._id } }, { timestamps: false });
    assert.equal(moved.modifiedCount, 1);
    assert.ok(await Moment.exists({ ...identity, userId: outsider._id }));

    const render = t.mock.fn();
    await assert.rejects(processRender(job, { paths, render }),
      { message: 'EDL ownership: missing owned Edit or Moment' }, format);
    assert.equal(render.mock.callCount(), 0, format);
  }
});

