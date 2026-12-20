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
const { Short, Edit, migrateShortMomentIndex, recoverStaleShortMigrationLock, assertShortIndexReady } = await import('../src/models/shorts.js');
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
  assert.throws(
    () => renderArguments('s', shortEdl({ videoId: 'a'.repeat(24), momentId: 'b'.repeat(24), start: 0, end: 5.1, layout: 'gameplay_full' }, 5.2),
      { format: { duration: '5.2' }, streams: [{ codec_type: 'video', index: 0, duration: '5.0' }] }, 'o'),
    /timeline/,
  );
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

test('ENOSPC rendering retires the exact attempt and removes partial output without publishing ready', async () => {
  const { id, job } = await approved();
  await assert.rejects(processRender(job, { paths, render: async (_video, _edl, output) => {
    await writeFile(output, 'partial output');
    throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
  } }), { code: 'ENOSPC' });
  const row = await Short.findOne({ _id: id, userId: owner._id });
  assert.equal(row.status, 'approved');
  assert.equal(row.renderPath, undefined);
  assert.match(row.renderError, /No space left/);
  assert.deepEqual(await readdir(path.join(paths.root, owner.id, id)), []);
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

test('editor export supports optional brandKitId snapshot alongside captions without disturbing unbranded shorts', async () => {
  const { createTemplateState, BRAND_TEMPLATES } = await import('../../shared/brandTemplates.mjs');
  const { auth, foreign, url } = await fixture();
  const { body: { short } } = await request(app).post(url).set(auth).send({}).expect(201);
  const endpoint = '/api/edits/' + short.editId;

  const chosenTpl = BRAND_TEMPLATES.find(t => t.id === 'bold-statement') ?? BRAND_TEMPLATES[0];
  const tpl = createTemplateState(chosenTpl);
  tpl.content[chosenTpl.supportedFields[0]] = 'EDL BRAND TEST';
  const { execFileSync: runSync } = await import('node:child_process');
  const logoBytes = runSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x64', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], { windowsHide: true });
  const kit = await BrandKit.create({
    userId: owner._id, name: 'Editor Kit', colors: ['#2244EE'],
    watermark: { pos: 'top-left', opacity: 0.7, scale: 0.14 },
    hasLogo: true, logoPng: logoBytes,
    template: tpl,
  });
  const wmKit = await BrandKit.create({
    userId: owner._id, name: 'Separate Watermark Kit', colors: ['#11AA44'],
    watermark: { pos: 'bottom-right', opacity: 0.6, scale: 0.16 },
    hasLogo: true, logoPng: logoBytes,
  });
  const foreignKit = await BrandKit.create({
    userId: outsider._id, name: 'Foreign Kit', colors: ['#991111'],
    watermark: { pos: 'top-right', opacity: 0.5, scale: 0.15 },
    template: tpl,
  });

  const { body: { edl } } = await request(app).get(endpoint).set(auth).expect(200);
  await request(app).put(endpoint).set(auth).set('If-Match', '"1"')
    .send({ edl: { ...edl, brandKitId: foreignKit.id } }).expect(200);
  await request(app).post(endpoint + '/render').set(auth).set('If-Match', '"2"').send({}).expect(404);
  await request(app).post(endpoint + '/render').set(foreign).set('If-Match', '"2"').send({}).expect(404);

  // Explicit watermark OFF (watermarkKitId omitted) must stay OFF even when BrandKit has a logo
  await request(app).put(endpoint).set(auth).set('If-Match', '"2"')
    .send({ edl: { ...edl, brandKitId: kit.id } }).expect(200);
  const accepted = (await request(app).post(endpoint + '/render').set(auth).set('If-Match', '"3"').send({}).expect(202)).body;
  assert.equal(accepted.status, 'approved');

  const row = await Short.findOne({ _id: short.id, userId: owner._id }).select('+renderWatermark').lean();
  assert.equal(String(row.brandKitId), kit.id);
  assert.equal(row.renderWatermark, undefined);
  assert.equal(row.brandSnapshot.template.content[chosenTpl.supportedFields[0]], 'EDL BRAND TEST');

  let receivedSnapshot = null;
  let receivedWatermark = 'unset';
  await processRender({ data: { shortId: short.id, userId: owner._id, delivery: accepted.delivery, attempt: accepted.attempt } }, {
    paths,
    render: async (_video, _edl, destination, _sig, opts) => {
      receivedSnapshot = opts.brandSnapshot;
      receivedWatermark = opts.watermark;
      await writeFile(destination, 'rendered-branded-short');
    },
  });
  assert.equal(receivedSnapshot.template.templateId, chosenTpl.id);
  assert.equal(receivedWatermark, undefined);
  assert.equal((await Short.findOne({ _id: short.id })).status, 'ready');

  // Explicit separate watermarkKitId + brandKitId keeps both independent
  const { body: { short: short2 } } = await request(app).post((await fixture()).url).set(auth).send({}).expect(201);
  const endpoint2 = '/api/edits/' + short2.editId;
  const { body: { edl: edl2 } } = await request(app).get(endpoint2).set(auth).expect(200);
  await request(app).put(endpoint2).set(auth).set('If-Match', '"1"')
    .send({ edl: { ...edl2, brandKitId: kit.id, watermarkKitId: wmKit.id } }).expect(200);
  await request(app).post(endpoint2 + '/render').set(auth).set('If-Match', '"2"').send({}).expect(202);
  const row2 = await Short.findOne({ _id: short2.id, userId: owner._id }).select('+renderWatermark').lean();
  assert.equal(String(row2.brandKitId), kit.id);
  assert.equal(String(row2.renderWatermark.kitId), wmKit.id);
});

test('migrateShortMomentIndex recovers safely from crashes at every stage, validates guard definitions and blocks unmigrated writes', async () => {
  const migDb = 'clipforge_mig_' + randomUUID().replaceAll('-', '');
  const conn = await mongoose.createConnection('mongodb://127.0.0.1:27017/' + migDb, { serverSelectionTimeoutMS: 3000 }).asPromise();
  const lockKey = (col) => 'short_moment_index:' + col.namespace;

  // Helper simulating a hard crash mid-migration: skips lock cleanup in finally and backdates leaseUntil cleanly.
  async function simulateCrashAtStage(col, locks, crashStage) {
    let lockDoc = null;
    const origDeleteOne = locks.deleteOne.bind(locks);
    locks.deleteOne = async () => ({ deletedCount: 0 });
    try {
      await assert.rejects(
        migrateShortMomentIndex({
          collection: col,
          migrationsCollection: locks,
          stepHook: async (stage) => {
            if (stage === crashStage) {
              lockDoc = await locks.findOne({ _id: lockKey(col) });
              await locks.updateOne({ _id: lockKey(col) }, { $set: { leaseUntil: new Date(Date.now() - 5000) } });
              throw new Error('SIMULATED_CRASH_' + stage);
            }
          },
        }),
        /SIMULATED_CRASH_/,
      );
    } finally {
      locks.deleteOne = origDeleteOne;
    }
    return lockDoc.token;
  }

  try {
    // 1. Crash recovery matrix across all 4 stages WITHOUT manually deleting the lock
    for (const stage of ['before_guard', 'after_guard', 'after_drop_legacy', 'after_create_target']) {
      const col = conn.db.collection('shorts_' + stage);
      const locks = conn.db.collection('migrations_' + stage);
      await col.createIndex({ userId: 1, momentId: 1 }, { unique: true, partialFilterExpression: { delivery: { $exists: true } }, name: 'userId_1_momentId_1' });
      await col.createIndex({ createdAt: -1 }, { name: 'custom_keep_idx' });

      const uid = new mongoose.Types.ObjectId();
      const mid = new mongoose.Types.ObjectId();
      await col.insertOne({ userId: uid, momentId: mid, delivery: 1 });
      await col.insertOne({ userId: uid, renderKind: 'brand', delivery: 1 });
      await assert.rejects(col.insertOne({ userId: uid, renderKind: 'brand', delivery: 1 }), e => e.code === 11000);

      const staleToken = await simulateCrashAtStage(col, locks, stage);

      // Even after after_drop_legacy, the shadow guard MUST continue rejecting duplicate moment-backed Shorts!
      await assert.rejects(col.insertOne({ userId: uid, momentId: mid, delivery: 1 }), e => e.code === 11000, `${stage} continuous uniqueness`);

      // Automatic migration must fail closed rather than stealing an occupied stale lock, and write readiness rejects
      await assert.rejects(migrateShortMomentIndex({ collection: col, migrationsCollection: locks }), /offline recovery/);
      await assert.rejects(assertShortIndexReady({ collection: col, migrationsCollection: locks }), e => e.code === 'INDEX_MIGRATION_REQUIRED');

      // Guarded offline recovery refuses without stop confirmation or matching token
      await assert.rejects(recoverStaleShortMigrationLock({ collection: col, migrationsCollection: locks, expectedToken: staleToken, confirmExecutorsStopped: false }), /stopped/);
      await assert.rejects(recoverStaleShortMigrationLock({ collection: col, migrationsCollection: locks, expectedToken: 'wrong-token', confirmExecutorsStopped: true }), /No matching/);

      const recovered = await recoverStaleShortMigrationLock({ collection: col, migrationsCollection: locks, expectedToken: staleToken, confirmExecutorsStopped: true });
      assert.ok(['migrated', 'unchanged'].includes(recovered.status), `${stage} recovered=${recovered.status}`);
      assert.equal((await migrateShortMomentIndex({ collection: col, migrationsCollection: locks })).status, 'unchanged');
      await assertShortIndexReady({ collection: col, migrationsCollection: locks });

      const idxs = await col.indexes();
      assert.ok(idxs.some(i => i.name === 'custom_keep_idx'), `${stage} preserved unrelated index`);
      assert.ok(!idxs.some(i => i.name === 'userId_1_momentId_1_v2_guard'), `${stage} cleaned guard`);
      const upgraded = idxs.find(i => i.name === 'userId_1_momentId_1');
      assert.equal(upgraded.unique, true);
      assert.deepEqual(upgraded.partialFilterExpression, { delivery: { $exists: true }, momentId: { $type: 'objectId' } });

      // Multiple brand renders without momentId now succeed; duplicate moment-backed Short still fails E11000
      await col.insertOne({ userId: uid, renderKind: 'brand', delivery: 1 });
      assert.equal(await col.countDocuments({ userId: uid, renderKind: 'brand' }), 2);
      await assert.rejects(col.insertOne({ userId: uid, momentId: mid, delivery: 1 }), e => e.code === 11000);
    }

    // 2. Concurrent startup attempts: second caller fails safely while first holds active lock
    const concCol = conn.db.collection('shorts_concurrent');
    const concLocks = conn.db.collection('migrations_concurrent');
    await concCol.createIndex({ userId: 1, momentId: 1 }, { unique: true, partialFilterExpression: { delivery: { $exists: true } }, name: 'userId_1_momentId_1' });
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const first = migrateShortMomentIndex({
      collection: concCol,
      migrationsCollection: concLocks,
      stepHook: async (s) => {
        if (s === 'after_guard') {
          paused.resolve();
          await resume.promise;
        }
      },
    });
    await paused.promise;
    await assert.rejects(migrateShortMomentIndex({ collection: concCol, migrationsCollection: concLocks }), /already in progress/);
    resume.resolve();
    assert.equal((await first).status, 'migrated');
    await assertShortIndexReady({ collection: concCol, migrationsCollection: concLocks });

    // 3. Incorrect shadow guard definition is replaced safely before legacy index is touched; failure preserves legacy
    const badGuardCol = conn.db.collection('shorts_bad_guard');
    const badGuardLocks = conn.db.collection('migrations_bad_guard');
    await badGuardCol.createIndex({ userId: 1, momentId: 1 }, { unique: true, partialFilterExpression: { delivery: { $exists: true } }, name: 'userId_1_momentId_1' });
    await badGuardCol.createIndex({ momentId: 1, userId: 1 }, { name: 'userId_1_momentId_1_v2_guard' }); // non-unique corrupted guard!
    await assert.rejects(assertShortIndexReady({ collection: badGuardCol, migrationsCollection: badGuardLocks }), e => e.code === 'INDEX_MIGRATION_REQUIRED');
    assert.equal((await migrateShortMomentIndex({ collection: badGuardCol, migrationsCollection: badGuardLocks })).status, 'migrated');
    await assertShortIndexReady({ collection: badGuardCol, migrationsCollection: badGuardLocks });

    // 4. Production admission & worker paths block cleanly when Short collection index is unverified/locked
    const { auth, url } = await fixture();
    const realLocks = Short.collection.conn.db.collection('migrations');
    await realLocks.insertOne({ _id: lockKey(Short.collection), token: randomUUID(), leaseUntil: new Date(Date.now() + 60000) });
    try {
      await request(app).post(url).set(auth).send({}).expect(503);
    } finally {
      await realLocks.deleteOne({ _id: lockKey(Short.collection) });
    }
    await request(app).post(url).set(auth).send({}).expect(201);
  } finally {
    await conn.dropDatabase().catch(() => {});
    await conn.close();
  }
});

test('splitting a landscape clip without removing footage preserves branded framing and edge markers', async () => {
  const { execFileSync: ffSync } = await import('node:child_process');
  const { createTemplateState, BRAND_TEMPLATES } = await import('../../shared/brandTemplates.mjs');
  const splitTpl = createTemplateState(BRAND_TEMPLATES.find(t => t.id === 'split-canvas'));
  splitTpl.visibility = Object.fromEntries(Object.keys(splitTpl.visibility).map(k => [k, false]));

  const workDir = await mkdtemp(path.join(tmpdir(), 'clipforge-split-brand-'));
  const upDir = path.join(workDir, 'uploads');
  const renDir = path.join(workDir, 'renders');
  await mkdir(upDir);
  await mkdir(renDir);
  try {
    const src = path.join(upDir, randomUUID() + '.mp4');
    ffSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i',
      'color=blue:s=1280x720:r=30:d=3,drawbox=x=0:y=0:w=360:h=720:color=red@1:t=fill,drawbox=x=920:y=0:w=360:h=720:color=lime@1:t=fill',
      '-f', 'lavfi', '-i', 'aevalsrc=0.1*sin(2*PI*440*t):c=stereo:s=48000:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src,
    ], { windowsHide: true });
    const vid = { _id: 'a'.repeat(24), userId: 'b'.repeat(24), filePath: src };
    const snap = { kitName: 'Split', colors: ['#111111'], template: splitTpl };

    const outUnsplit = path.join(renDir, vid.userId, 'c'.repeat(24), randomUUID() + '.mp4');
    const outSplit = path.join(renDir, vid.userId, 'd'.repeat(24), randomUUID() + '.mp4');
    await mkdir(path.dirname(outUnsplit), { recursive: true });
    await mkdir(path.dirname(outSplit), { recursive: true });

    const edlSingle = shortEdl({ videoId: vid._id, momentId: 'c'.repeat(24), start: 0, end: 3, layout: 'gameplay_full' }, 3);
    const edlSplit = shortEdl({ videoId: vid._id, momentId: 'd'.repeat(24), start: 0, end: 3, layout: 'gameplay_full' }, 3);
    const [baseItem] = edlSplit.tracks[0].items;
    edlSplit.tracks[0].items = [
      { ...baseItem, id: 'p1', start: 0, duration: 1.5, in: 0, out: 1.5 },
      { ...baseItem, id: 'p2', start: 1.5, duration: 1.5, in: 1.5, out: 3 },
    ];

    await renderMedia(vid, edlSingle, outUnsplit, undefined, { sourceRoot: upDir, brandSnapshot: snap });
    await renderMedia(vid, edlSplit, outSplit, undefined, { sourceRoot: upDir, brandSnapshot: snap });

    const sampleRgb = (file, t) => ffSync('ffmpeg', [
      '-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ], { windowsHide: true, maxBuffer: 8e6 });

    for (const ts of [0.5, 2.2]) {
      const a = sampleRgb(outUnsplit, ts);
      const b = sampleRgb(outSplit, ts);
      const px = (buf, x, y) => [...buf.subarray((y * 1080 + x) * 3, (y * 1080 + x) * 3 + 3)];
      // Media fills top half of split-canvas (ratio 48% -> y=250): left=red, center=blue, right=green
      const [lr, lg] = px(b, 40, 250);
      const [cr, , cb] = px(b, 540, 250);
      const [rr, rg] = px(b, 1040, 250);
      assert.ok(lr > 180 && lg < 60, `left red edge lost at t=${ts}: ${px(b, 40, 250)}`);
      assert.ok(cb > 180 && cr < 60, `center blue lost at t=${ts}: ${px(b, 540, 250)}`);
      assert.ok(rg > 180 && rr < 60, `right green edge lost at t=${ts}: ${px(b, 1040, 250)}`);
      for (const [sx, sy] of [[40, 250], [540, 250], [1040, 250]]) {
        const pa = px(a, sx, sy);
        const pb = px(b, sx, sy);
        assert.ok(pa.every((ch, i) => Math.abs(ch - pb[i]) <= 20), `framing drift at (${sx},${sy}) t=${ts}: ${pa} vs ${pb}`);
      }
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('edit render cancel handles queued jobs, aborts active render cleanly, preserves ready MP4s, and allows re-export', async () => {
  const { auth, foreign, url } = await fixture();
  const created = await request(app).post(url).set(auth).send({}).expect(201);
  const { id: shortId, editId } = created.body.short;
  const editDoc = await Edit.findById(editId).lean();
  const baseRevision = editDoc.version;

  // Start export via manual editor endpoint
  const started = await request(app).post(`/api/edits/${editId}/render`)
    .set(auth).set('If-Match', `"${baseRevision}"`).expect(202);
  assert.equal(started.body.status, 'approved');
  assert.equal(started.body.delivery, 1);

  // Foreign user cannot cancel (returns 404)
  await request(app).post(`/api/edits/${editId}/render/cancel`).set('If-Match', '"1"').set(foreign).expect(404);

  // Cancel while queued restores draft & lastRenderOutcome === 'cancelled' (idempotent on repeat)
  const cancelledQueued = await request(app).post(`/api/edits/${editId}/render/cancel`).set('If-Match', '"1"').set(auth).expect(200);
  assert.equal(cancelledQueued.body.status, 'draft');
  assert.equal(cancelledQueued.body.stage, 'cancelled');
  const repeatCancel = await request(app).post(`/api/edits/${editId}/render/cancel`).set('If-Match', '"1"').set(auth).expect(200);
  assert.equal(repeatCancel.body.status, 'draft');

  // Re-export -> simulate active worker process -> cancel mid-render kills child signal & cleans partial artifact
  const reStarted = await request(app).post(`/api/edits/${editId}/render`)
    .set(auth).set('If-Match', `"${baseRevision}"`).expect(202);
  assert.equal(reStarted.body.delivery, 2);
  await request(app).post(`/api/edits/${editId}/render/cancel`).set(auth).set('If-Match', '"1"').expect(409);
  const activeRow = await Short.findById(shortId).lean();

  let workerAborted = false;
  let partialAttemptFile = '';
  const startedRender = Promise.withResolvers();
  const releaseWait = Promise.withResolvers();
  const abortObserved = Promise.withResolvers();

  const renderPromise = processRender(
    { data: { shortId, userId: String(owner._id), delivery: activeRow.delivery, attempt: 1 } },
    {
      paths,
      render: async (_v, _e, dest, signal) => {
        partialAttemptFile = dest;
        await writeFile(dest, 'partial-mp4-bytes');
        signal.addEventListener('abort', () => {
          workerAborted = true;
          abortObserved.resolve();
        }, { once: true });
        startedRender.resolve();
        await releaseWait.promise;
        signal.throwIfAborted();
      },
    },
  );

  await startedRender.promise;
  const cancelling = await request(app).post(`/api/edits/${editId}/render/cancel`).set('If-Match', '"2"').set(auth);
  assert.ok([200, 202].includes(cancelling.status));
  await abortObserved.promise;
  // Losing the BullMQ record does not prove that the encoder has exited.
  await dispatchRenders({ getJobState: async () => 'unknown', add: async () => {} });
  const waiting = await Short.findOne({ _id: shortId, userId: owner._id }).lean();
  assert.equal(waiting.status, 'cancelling');
  assert.ok(waiting.renderLeaseToken);
  await access(partialAttemptFile);
  releaseWait.resolve();
  await renderPromise.catch(() => {});

  assert.equal(workerAborted, true);
  await assert.rejects(access(partialAttemptFile), { code: 'ENOENT' });

  const afterActiveCancel = await Short.findById(shortId).lean();
  assert.equal(afterActiveCancel.status, 'draft');
  assert.equal(afterActiveCancel.lastRenderOutcome, 'cancelled');
  assert.equal(afterActiveCancel.attemptToken, undefined);

  // Re-export once more and allow it to reach 'ready' -> cancel afterwards MUST preserve 'ready' MP4
  const thirdStart = await request(app).post(`/api/edits/${editId}/render`)
    .set(auth).set('If-Match', `"${baseRevision}"`).expect(202);
  assert.equal(thirdStart.body.delivery, 3);

  let readyPath = '';
  await processRender(
    { data: { shortId, userId: String(owner._id), delivery: 3, attempt: 1 } },
    {
      paths,
      render: async (_v, _e, dest) => {
        readyPath = dest;
        await writeFile(dest, 'valid-final-mp4');
      },
    },
  );
  const cancelReady = await request(app).post(`/api/edits/${editId}/render/cancel`).set('If-Match', '"3"').set(auth).expect(200);
  assert.equal(cancelReady.body.status, 'ready');
  await access(readyPath);
});

test('editor cancellation cannot restore a gallery approval to draft', async () => {
  const { auth, url } = await fixture();
  const { id, editId } = (await request(app).post(url).set(auth).send({}).expect(201)).body.short;
  await request(app).post('/api/shorts/'+id+'/approve').set(auth).send({delivery:0}).expect(200);
  await request(app).post('/api/edits/'+editId+'/render/cancel').set(auth).set('If-Match','"1"').expect(409);
  assert.equal((await Short.findOne({_id:id,userId:owner.id})).status,'approved');
});

