import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkApprovedEdit, legacyEdit, shortEdl, validateEdl } from '../src/modules/shorts/edl.js';
import { attemptPath, renderArguments, renderMedia, verifyOutput } from '../src/modules/shorts/shorts.media.js';
import { Edit } from '../src/models/shorts.js';
import layouts from '../src/modules/shorts/layouts.json' with { type: 'json' };

const videoId = 'a'.repeat(24), momentId = 'b'.repeat(24), userId = 'c'.repeat(24), shortId = 'd'.repeat(24);
const range = { videoId, momentId, start: 2, end: 18 };
const make = (layout = 'gameplay_full') => shortEdl({ ...range, layout }, 20);
const old = { version: 1, ...range, layout: 'gameplay_full', regions: layouts.gameplay_full,
  canvas: [1080,1920], audio: 'loudnorm' };
const meta = { format: { duration: '20' }, streams: [{ index: 0, codec_type: 'video', duration: '20' },
  { index: 1, codec_type: 'audio' }] };
const output = { format: { format_name: 'mp4' }, streams: [
  { codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920, duration: '16.0' },
  { codec_type: 'audio', codec_name: 'aac', duration: '16.0' },
] };
const expected = async name => JSON.parse(await readFile(new URL('./fixtures/edl/'+name+'.argv.json', import.meta.url)));
for (const [name,preset,silent] of [['gameplay-full','gameplay_full',false],['blur-fill','blur_fill',false],
  ['silent-audio','gameplay_full',true]]) {
  test('EDL argv golden: '+name, async () => {
    const metadata = silent ? { ...meta, streams: meta.streams.slice(0,1) } : meta;
    assert.deepEqual(renderArguments('original.mp4', make(preset), metadata, 'attempt.mp4'), await expected(name));
  });
}

test('golden comparison detects one unexpected token', async () => {
  const argv = renderArguments('original.mp4', make(), meta, 'attempt.mp4');
  argv[argv.indexOf('-crf')+1] = '19';
  const fixture = await expected('gameplay-full');
  assert.throws(() => assert.deepEqual(argv,fixture), assert.AssertionError);
});

test('structural and semantic validation rejects invalid fields, references and times on save', async () => {
  const changes = [
    d => { d.version = 2; }, d => { delete d.id; }, d => { d.extra = true; },
    d => { d.assets.push(d.assets[0]); }, d => { d.tracks[1].id = 'v1'; },
    d => { d.tracks[2].items.push({ id:'clip',start:0,duration:1,text:'text',style:'default' }); },
    d => { d.tracks[0].type = 'unknown'; }, d => { d.assets[0].kind = 'font'; },
    (_,i) => { i.assetId = 'missing'; }, (_,i) => { i.out = 21; }, (_,i) => { i.start = 1; },
    (_,i) => { i.speed = 2; }, (_,i) => { i.reverse = 'false'; }, (_,i) => { i.volume = -1; },
    (_,i) => { i.fadeIn = 9; i.fadeOut = 8; }, (_,i) => { i.transform.crop = [0.7,0,0.5,1]; },
    (_,i) => { i.transform.opacity = 2; }, (_,i) => { i.keyframes = {scale:[{t:17,v:1}]}; },
    (_,i) => { i.keyframes = {opacity:[{t:0,v:-1}]}; }, (_,i) => { i.transition.duration = 2; },
    d => { d.captions = {source:'transcript'}; }, d => { d.layout.regions[0].dstRect[2] = 0; },
    d => { d.export.width = 720; }, d => { d.export.fps = 24; },
  ];
  for (const change of changes) {
    const d = make();
    change(d,d.tracks[0].items[0]);
    assert.throws(() => validateEdl(d), /EDL/);
    await assert.rejects(new Edit({userId,shortId,edl:d}).validate(), /edl/i);
  }
  const valid = make();
  valid.tracks[1].id = valid.assets[0].id;
  await new Edit({userId,shortId,edl:valid}).validate();
});

test('valid unsupported edits produce field-specific capability errors before executing a probe', async () => {
  const changes = [
    ['transform',(_,i) => { i.transform.x = 4; }], ['reverse',(_,i) => { i.reverse = true; }],
    ['speed', (d,i) => { i.speed = 2; d.duration = i.duration = 8; }],
    ['volume',(_,i) => { i.volume = 0; }], ['fadeOut',(_,i) => { i.fadeOut = .3; }],
    ['keyframes',(_,i) => { i.keyframes = {scale:[{t:0,v:1,ease:'easeOut'},{t:.3,v:1.15}]}; }],
    ['transition',(_,i) => { i.transition = {type:'crossfade',duration:.5}; }],
    ['captions',d => { d.captions = {source:'transcript',presetId:'preset',offset:-.2}; }],
    ['audio track',(d,i) => { d.tracks[1].items = [{...i,id:'a2'}]; }],
    ['text track',d => { d.tracks[2].items = [{id:'text',text:'title',style:'default',start:1,duration:3}]; }],
    ['additional clip',(d,i) => { d.tracks[0].items.push({...i,id:'clip2'}); }],
    ['layout.preset',d => { d.layout.preset = 'facecam_circle'; }],
    ['layout.regions',d => { d.layout.regions[0].border = 5; }],
    ['export.bitrate',d => { d.export.bitrate = 128000; }],
  ];
  for (const [field,change] of changes) {
    const d = make();
    change(d,d.tracks[0].items[0]);
    validateEdl(d);
    await assert.rejects(renderMedia({_id:videoId}, d, 'unused', undefined, {execute:assert.fail}),
      error => error.message.includes(field) && error.message.includes('unsupported'));
  }
  for (const codec of ['h264_nvenc','cuda']) {
    const d = make();
    d.export.encoder = codec;
    await assert.rejects(renderMedia({_id:videoId},d,'unused',undefined,{execute:assert.fail}), /encoder/);
  }
});

test('approval guard binds canonical and legacy Edits to the owned original, Moment, range and layout', () => {
  const row = { momentId,sourceStart:2,sourceEnd:18,layout:'gameplay_full' };
  const check = (edl,overrides={},exists=true) => checkApprovedEdit({edl},{...row,...overrides},{_id:videoId},exists);
  for (const d of [old,make()]) {
    check(d);
    for (const mismatch of [{momentId:userId},{sourceStart:3},{sourceEnd:17},{layout:'blur_fill'}]) {
      assert.throws(() => check(d,mismatch), /approved Short/);
    }
    assert.throws(() => check(d,{},false),/ownership/);
  }
  for (const invalid of [{...old,tracks:[]},{...old,audio:'mute'},{...old,regions:[]},{...old,version:2}]) {
    assert.throws(() => legacyEdit(invalid));
  }
  assert.throws(() => validateEdl({...make(),start:2}));
  for (const bad of ['video:'+userId,'../uploads/private.mp4','C:/private.mp4']) {
    const d = make(); d.assets[0].path = bad; assert.throws(() => check(d),/approved Short/);
  }
});

test('legacy migration uses the probed duration in memory and delivers identical argv to canonical rendering', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(),'clipforge-edl-')));
  const sourceRoot = path.join(dir,'uploads');
  try {
    await mkdir(sourceRoot);
    const video = { userId, _id:videoId, filePath:path.join(sourceRoot,randomUUID()+'.mp4') };
    await writeFile(video.filePath,'fixture');
    const dest = await attemptPath({userId,_id:shortId},randomUUID(),{root:path.join(dir,'renders'),create:true});
    const commands = [];
    const execute = async (program,args) => {
      if (program === 'ffprobe') return JSON.stringify(args.at(-1) === video.filePath ? meta : output);
      commands.push(args); await writeFile(dest,'mock output');
    };
    const before = structuredClone(old);
    for (const d of [old,make()]) {
      await renderMedia(video,d,dest,undefined,{sourceRoot,execute});
      await rm(dest);
    }
    assert.deepEqual(commands[0],commands[1]); assert.deepEqual(old,before);
    await assert.rejects(renderMedia(video,make(),path.join(dir,'outside.mp4'),undefined,{sourceRoot,execute:assert.fail}));
    await link(video.filePath,dest);
    await assert.rejects(renderMedia(video,make(),dest,undefined,{sourceRoot,execute:assert.fail}),/already exists/);
    await rm(dest);
    await link(video.filePath,path.join(sourceRoot,randomUUID()+'.mp4'));
    await assert.rejects(renderMedia(video,make(),dest,undefined,{sourceRoot,execute:assert.fail}),/original upload file/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('ffprobe verification uses requested EDL dimensions and independent per-stream tolerances', () => {
  const data = structuredClone(output); data.streams[0].width = 720;
  verifyOutput(data,16,[720,1920]);
  assert.throws(() => verifyOutput(data,16,[1080,1920]));
  for (const s of data.streams) {
    s.duration = '16.10'; verifyOutput(data,16,[720,1920]);
    s.duration = '16.101'; assert.throws(() => verifyOutput(data,16,[720,1920]));
    s.duration = '16.0';
  }
});
