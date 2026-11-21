import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  { codec_type: 'video', codec_name: 'h264', avg_frame_rate: '30/1', width: 1080, height: 1920, duration: '16.0' },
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

function montage(layout) {
  const d = make(layout);
  d.duration = 2;
  d.fps = d.export.fps = 24;
  d.resolution = [720,720];
  d.export.width = d.export.height = 720;
  d.layout = { preset: layout, regions: d.layout.regions.map(r => ({ ...r, dstRect: [0,0,720,720] })) };
  const [base] = d.tracks[0].items;
  d.tracks[0].items = [
    { ...base, id:'red', start:1.25, duration:0.5, in:0.25, out:0.75 },
    { ...base, id:'blue', start:0.25, duration:0.5, in:1.25, out:1.75 },
  ];
  return d;
}

test('a valid full-span single clip must round to at least one output frame before FFmpeg', () => {
  const edl = make();
  const clip = edl.tracks[0].items[0];
  clip.in = 0;
  edl.duration = clip.duration = clip.out = 0.01;
  assert.doesNotThrow(() => validateEdl(edl));
  const build = () => renderArguments('original.mp4', edl, meta, 'attempt.mp4');
  assert.throws(build, /Clip clip is shorter than one visible output frame/);
  edl.duration = clip.duration = clip.out = 0.5 / edl.fps;
  assert.doesNotThrow(build);
});

test('watermark input preserves silent audio mapping and composes before ASS for each layout', () => {
  const kitId = 'e'.repeat(24);
  const snapshot = { kitId,pos:'bottom-left',opacity:.45,scale:.2 };
  const silent = {...meta,streams:meta.streams.filter(stream => stream.codec_type !== 'audio')};
  for (const d of [make(),montage('blur_fill')]) {
    const hasGaps = d.tracks[0].items.length > 1;
    d.watermarkKitId = kitId;
    d.captions = {source:'transcript',presetId:'classic-v1',offset:0};
    const args = renderArguments('original.mp4',d,silent,'output.mp4',true,snapshot);
    const graph = args[args.indexOf('-filter_complex')+1];
    assert.match(graph,/scale=(144|216):\1:force_original_aspect_ratio=decrease/);
    assert.match(graph,/colorchannelmixer=aa=0\.45\[brand\];\[v\]\[brand\]overlay=x=(25|38):y=H-h-\1/);
    assert.ok(graph.indexOf('[watermarked]ass=') > graph.indexOf('overlay='));
    assert.deepEqual(args.flatMap((arg,i) => arg==='-map' ? [args[i+1]] : []),
      ['[captioned]',hasGaps ? '[a]' : '1:a:0']);
    assert.throws(() => renderArguments('original.mp4',d,silent,'output.mp4',true,{...snapshot,opacity:2}),/snapshot/);
  }
});

test('timeline bounds, split continuity, probe ranges and command budgets', () => {
  const args = d => renderArguments('original.mp4',d,meta,'out.mp4');
  const split = make();
  const [item] = split.tracks[0].items;
  split.tracks[0].items = [{ ...item, duration:8, out:10 }, { ...item, id:'right', start:8, duration:8, in:10 }];
  assert.deepEqual(args(split).filter((_,i,a) => a[i-1] === '-ss'), ['2','10']);
  const d = montage('gameplay_full');
  assert.throws(() => renderArguments('video', d, { ...meta, format:{duration:'1.5'} }, 'out'), /blue.*outside/);
  d.tracks[0].items = [];
  assert.throws(() => args(d), /at least one/);
  d.duration = 33;
  d.tracks[0].items = Array.from({length:33}, (_,i) => ({...item,id:String(i),start:i,duration:1,in:0,out:1}));
  assert.throws(() => args(d), /32 clips/);
  d.tracks[0].items.pop();
  assert.throws(() => renderArguments('x'.repeat(1000),d,meta,'out'), /too large/);
  for (const avg_frame_rate of ['24/1','0/0','',undefined]) {
    const probe = structuredClone(output);
    probe.streams[0].avg_frame_rate = avg_frame_rate;
    assert.throws(() => verifyOutput(probe,16), /verification/);
  }
});

for (const [preset,hasAudio] of [['gameplay_full',true],['blur_fill',false]]) {
  test('decoded montage: '+preset+', reordered cuts, three black gaps and '+(hasAudio?'aligned tone':'silent fallback'), async () => {
    const dir = await mkdtemp(path.join(tmpdir(),'clipforge-montage-'));
    const source = path.join(dir,'source.mp4'), dest = path.join(dir,'render.mp4');
    const ff = args => execFileSync('ffmpeg',['-nostdin','-v','error',...args]);
    const probe = file => JSON.parse(execFileSync('ffprobe',['-v','error','-show_format','-show_streams','-of','json',file]));
    try {
      ff(['-f','lavfi','-i',"color=red:s=96x64:r=24:d=2,drawbox=color=blue:t=fill:enable='gte(t,1)'",
        ...(hasAudio ? ['-f','lavfi','-i',"aevalsrc='if(lt(t,1),0.3*sin(2*PI*440*t),0)':s=48000:d=2",'-c:a','aac'] : []),
        '-c:v','libx264',source]);
      ff(renderArguments(source,montage(preset),probe(source),dest));
      verifyOutput(probe(dest),2,[720,720],24);
      const pixels = ff(['-i',dest,'-an','-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','pipe:1']);
      const pcm = ff(['-i',dest,'-vn','-ac','1','-ar','48000','-f','s16le','pipe:1']);
      assert.equal(pixels.length,48*3);
      for (const [t,color] of [[0.125,'black'],[0.5,'blue'],[1,'black'],[1.5,'red'],[1.875,'black']]) {
        const offset = Math.round(t*24)*3;
        const [r,g,b] = pixels.subarray(offset,offset+3);
        if (color === 'black') assert.ok(Math.max(r,g,b)<12);
        else assert.ok(color === 'red' ? r>180 && b<50 : b>180 && r<50);
        let peak = 0;
        for (let i = t*48000; i < t*48000+960; i++) peak = Math.max(peak,Math.abs(pcm.readInt16LE(i*2)));
        assert.ok(hasAudio && color === 'red' ? peak>100 : peak<10, 'unexpected audio at '+t+': '+peak);
      }
    } finally { await rm(dir,{recursive:true,force:true}); }
  });
}
