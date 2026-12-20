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
    (_,i) => { i.speed = 2; }, (_,i) => { i.speed = 9; }, (_,i) => { i.speed = 0.1; },
    (_,i) => { i.speedCurve = { ease: 'linear', points: [{ t: 0, v: 2 }, { t: 1, v: 2 }] }; },
    (_,i) => { i.reverse = 'false'; }, (_,i) => { i.volume = -1; },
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
    ['transform.crop',(_,i) => { i.transform.crop = [0.1,0.1,0.8,0.8]; }], ['reverse',(_,i) => { i.reverse = true; }],
    ['transition',(_,i) => { i.transition = {type:'crossfade',duration:.5}; }],
    ['captions',d => { d.captions = {source:'transcript',presetId:'preset',offset:-.2}; }],
    ['text track',d => { d.tracks[2].items = [{id:'text',text:'title',style:'default',start:1,duration:3}]; }],
    ['additional clip',(d,i) => { d.tracks[0].items.push({...i,id:'clip2'}); }],
    ['overlapping audio clip',(d,i) => { d.duration = 17; d.tracks[1].items = [{...i,id:'a1',start:0},{...i,id:'a2',start:1}]; }],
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

function measureToneHz(pcm, startSec, durSec, sampleRate = 48000) {
  const from = Math.max(0, Math.floor(startSec * sampleRate));
  const to = Math.min(Math.floor((startSec + durSec) * sampleRate), Math.floor(pcm.length / 2) - 1);
  let crossings = 0, peak = 0;
  let prev = pcm.readInt16LE(from * 2);
  for (let i = from + 1; i < to; i++) {
    const cur = pcm.readInt16LE(i * 2);
    peak = Math.max(peak, Math.abs(cur));
    if (prev <= 0 && cur > 0) crossings++;
    prev = cur;
  }
  const actualDur = (to - from) / sampleRate;
  return { hz: crossings / actualDur, peak };
}

test('decoded speed rendering (0.25x, 0.5x, 2x, 8x) preserves exact duration and 440Hz pitch', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipforge-speed-'));
  const source = path.join(dir, 'source.mp4');
  const ff = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { maxBuffer: 16e6 });
  const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]));
  try {
    ff([
      '-f', 'lavfi', '-i', 'color=red:s=96x96:r=24:d=4',
      '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*440*t):c=stereo:s=48000:d=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source,
    ]);
    const metaSrc = probe(source);
    for (const speed of [0.25, 0.5, 2, 8]) {
      const dest = path.join(dir, `speed_${speed}.mp4`);
      const d = make('gameplay_full');
      d.fps = d.export.fps = 24;
      d.resolution = [720, 720];
      d.export.width = d.export.height = 720;
      d.layout.regions = d.layout.regions.map(r => ({ ...r, dstRect: [0, 0, 720, 720] }));
      d.assets[0].duration = 4;
      const outDur = 4 / speed;
      d.duration = outDur;
      d.tracks[0].items = [{
        id: 'clip', assetId: 'source', start: 0, duration: outDur, in: 0, out: 4,
        speed, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0,
        transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, crop: [0, 0, 1, 1] },
        transition: { type: 'none', duration: 0 },
      }];
      ff(renderArguments(source, d, metaSrc, dest));
      verifyOutput(probe(dest), outDur, [720, 720], 24);
      const pcm = ff(['-i', dest, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1']);
      const { hz, peak } = measureToneHz(pcm, 0.05, Math.max(0.25, outDur - 0.1));
      assert.ok(peak > 1000, `silent output at ${speed}x: ${peak}`);
      assert.ok(Math.abs(hz - 440) < 35, `pitch shifted at ${speed}x: measured ${hz.toFixed(1)}Hz`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('decoded speedCurve ramp preserves calculated duration, swap timing, and 440Hz pitch', async () => {
  const { compileClipTiming } = await import('../../shared/edl/timing.mjs');
  const dir = await mkdtemp(path.join(tmpdir(), 'clipforge-curve-'));
  const source = path.join(dir, 'source.mp4'), dest = path.join(dir, 'curve.mp4');
  const ff = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { maxBuffer: 16e6 });
  const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]));
  try {
    ff([
      '-f', 'lavfi', '-i', "color=red:s=96x96:r=24:d=3,drawbox=color=blue:t=fill:enable='gte(t,1.5)'",
      '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*440*t):c=stereo:s=48000:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source,
    ]);
    const metaSrc = probe(source);
    const speedCurve = {
      ease: 'easeInOut',
      points: [{ t: 0, v: 0.5 }, { t: 1.5, v: 2 }, { t: 3, v: 0.5 }],
    };
    const clip = {
      id: 'clip', assetId: 'source', start: 0, duration: 3, in: 0, out: 3,
      speed: 1, speedCurve, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0,
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, crop: [0, 0, 1, 1] },
      transition: { type: 'none', duration: 0 },
    };
    const compiled = compileClipTiming(clip);
    clip.duration = compiled.duration;
    const d = make('gameplay_full');
    d.fps = d.export.fps = 24;
    d.resolution = [720, 720];
    d.export.width = d.export.height = 720;
    d.layout.regions = d.layout.regions.map(r => ({ ...r, dstRect: [0, 0, 720, 720] }));
    d.assets[0].duration = 3;
    d.duration = clip.duration;
    d.tracks[0].items = [clip];

    ff(renderArguments(source, d, metaSrc, dest));
    verifyOutput(probe(dest), clip.duration, [720, 720], 24);
    const pixels = ff(['-i', dest, '-an', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
    const startPx = pixels.subarray(3 * 2, 3 * 3); // frame 2 -> red
    const blueFrame = Array.from({length:pixels.length / 3}, (_,i)=>pixels[3*i+2]).findIndex(b=>b>180);
    assert.ok(Math.abs(blueFrame / 24 - compiled.duration/2) <= 2/24, 'colour cut outside mapped frame window');
    const endPx = pixels.subarray(Math.max(0, pixels.length - 9), Math.max(0, pixels.length - 6)); // near end -> blue
    assert.ok(startPx[0] > 180 && startPx[2] < 60, `expected red start: ${[...startPx]}`);
    assert.ok(endPx[2] > 180 && endPx[0] < 60, `expected blue end: ${[...endPx]}`);
    const pcm = ff(['-i', dest, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1']);
    const { hz, peak } = measureToneHz(pcm, 0.1, Math.min(2, clip.duration - 0.2));
    assert.ok(peak > 1000, `silent curve output: ${peak}`);
    assert.ok(Math.abs(hz - 440) < 40, `pitch shifted across curve: ${hz.toFixed(1)}Hz`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('decoded keyframe animation (zoom 100%->200%->100%, pan, rotation, opacity) matches expected pixels', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipforge-keyframes-'));
  const source = path.join(dir, 'source.mp4');
  const ff = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { maxBuffer: 16e6 });
  const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]));
  const samplePx = (file, t, x, y) => {
    const buf = ff(['-ss', String(t), '-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
    return [...buf.subarray((y * 720 + x) * 3, (y * 720 + x) * 3 + 3)];
  };
  try {
    // Blue background with centered 240x240 red square + top band lime when unrotated
    ff([
      '-f', 'lavfi', '-i',
      'color=blue:s=720x720:r=24:d=2,drawbox=x=0:y=0:w=720:h=160:color=lime:t=fill,drawbox=x=240:y=240:w=240:h=240:color=red:t=fill',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source,
    ]);
    const metaSrc = probe(source);

    // 1) Zoom 1 -> 2 -> 1 & pan x: 0 -> 120 -> 0 & opacity 1 -> 0 -> 1 split check
    const zoomDest = path.join(dir, 'zoom_pan.mp4');
    const dZoom = make('gameplay_full');
    dZoom.fps = dZoom.export.fps = 24;
    dZoom.resolution = [720, 720];
    dZoom.export.width = dZoom.export.height = 720;
    dZoom.layout.regions = dZoom.layout.regions.map(r => ({ ...r, dstRect: [0, 0, 720, 720] }));
    dZoom.assets[0].duration = 2;
    dZoom.duration = 2;
    dZoom.tracks[0].items = [{
      id: 'clip', assetId: 'source', start: 0, duration: 2, in: 0, out: 2,
      speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0,
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, crop: [0, 0, 1, 1] },
      keyframes: {
        scale: [{ t: 0, v: 1, ease: 'linear' }, { t: 1, v: 2, ease: 'linear' }, { t: 2, v: 1 }],
        x: [{ t: 0, v: 0, ease: 'linear' }, { t: 1, v: 120, ease: 'linear' }, { t: 2, v: 0 }],
      },
      transition: { type: 'none', duration: 0 },
    }];
    ff(renderArguments(source, dZoom, metaSrc, zoomDest));
    verifyOutput(probe(zoomDest), 2, [720, 720], 24);
    // At t=0 (1x, x=0): (200,360) is blue outside 240..480 box; at t=1 (2x, x=+120): center of red moves to x=480 with half-width 240 -> (280,360) is red!
    const startEdge = samplePx(zoomDest, 0.05, 200, 360);
    const zoomedCenter = samplePx(zoomDest, 1.0, 280, 360);
    assert.ok(startEdge[2] > 170 && startEdge[0] < 60, `t=0 expected blue outside box: ${startEdge}`);
    assert.ok(zoomedCenter[0] > 170 && zoomedCenter[2] < 60, `t=1 expected zoomed shifted red: ${zoomedCenter}`);

    // 2) Rotation 90deg clockwise (top lime band rotates to right edge) & opacity fade to 0 at t=1
    const rotOpDest = path.join(dir, 'rot_op.mp4');
    const dRot = structuredClone(dZoom);
    dRot.tracks[0].items[0].keyframes = {
      rotation: [{ t: 0, v: 90, ease: 'linear' }, { t: 2, v: 90 }],
      opacity: [{ t: 0, v: 1, ease: 'linear' }, { t: 1, v: 0, ease: 'linear' }, { t: 2, v: 1 }],
    };
    ff(renderArguments(source, dRot, metaSrc, rotOpDest));
    verifyOutput(probe(rotOpDest), 2, [720, 720], 24);
    const rightBand = samplePx(rotOpDest, 0.05, 650, 360); // 90deg CW puts top y=0..160 at right x=560..720!
    const midFade = samplePx(rotOpDest, 1.0, 360, 360); // opacity 0 -> black
    assert.ok(rightBand[1] > 170 && rightBand[0] < 80, `rotation 90deg expected lime on right: ${rightBand}`);
    assert.ok(Math.max(...midFade) < 16, `opacity 0 expected black at center: ${midFade}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('renderMedia executes combined speedCurve, zoom keyframes, and burned-in ASS captions', async () => {
  const { compileClipTiming } = await import('../../shared/edl/timing.mjs');
  const workDir = await mkdtemp(path.join(tmpdir(), 'clipforge-combo-'));
  const upDir = path.join(workDir, 'uploads');
  const renDir = path.join(workDir, 'renders');
  await mkdir(upDir);
  await mkdir(renDir);
  const src = path.join(upDir, randomUUID() + '.mp4');
  const vid = { _id: 'a'.repeat(24), userId: 'b'.repeat(24), filePath: src };
  const dest = path.join(renDir, vid.userId, 'c'.repeat(24), randomUUID() + '.mp4');
  await mkdir(path.dirname(dest), { recursive: true });
  try {
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=navy:s=360x640:r=24:d=2',
      '-f', 'lavfi', '-i', 'aevalsrc=0.2*sin(2*PI*440*t):c=stereo:s=48000:d=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src,
    ], { windowsHide: true });
    const curve = { ease: 'linear', points: [{ t: 0, v: 0.5 }, { t: 2, v: 2 }] };
    const clip = {
      id: 'clip', assetId: 'source', start: 0, duration: 2, in: 0, out: 2,
      speed: 1, speedCurve: curve, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0,
      transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, crop: [0, 0, 1, 1] },
      keyframes: { scale: [{ t: 0, v: 1, ease: 'easeInOut' }, { t: 1, v: 1.5 }] },
      transition: { type: 'none', duration: 0 },
    };
    clip.duration = compileClipTiming(clip).duration;
    const d = make('gameplay_full');
    d.fps = d.export.fps = 24;
    d.assets[0].duration = 2;
    d.duration = clip.duration;
    d.tracks[0].items = [clip];
    d.captions = { source: 'transcript', presetId: 'classic-v1', offset: 0, enabled: true };
    await renderMedia(vid, d, dest, undefined, {
      sourceRoot: upDir,
      captionWords: [{ w: 'HELLO', s: 0.1, e: 1.9 }, { w: 'WORLD', s: 0.5, e: 1.9 }],
    });
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', dest]));
    verifyOutput(probe, clip.duration, [1080, 1920], 24);
    const captionFrame = execFileSync('ffmpeg', ['-v','error','-ss','0.8','-i',dest,'-frames:v','1',
      '-vf','crop=iw:ih/3:0:2*ih/3,scale=360:214','-pix_fmt','rgb24','-f','rawvideo','pipe:1']);
    let brightPixels = 0;
    for (let i=0; i<captionFrame.length; i+=3) {
      if (captionFrame[i]>160 && captionFrame[i+1]>140) brightPixels++;
    }
    assert.ok(brightPixels>20, 'expected visible ASS word pixels over the navy source');
    const controller = new AbortController();
    const cancelledPath = path.join(path.dirname(dest), randomUUID()+'.mp4');
    await assert.rejects(renderMedia(vid, d, cancelledPath, controller.signal, {
      sourceRoot: upDir,
      captionWords: [{ w:'HELLO', s:0.1, e:1.9 }],
      onProgress: () => controller.abort(),
    }), { name:'AbortError' });
    assert.equal(controller.signal.aborted, true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

function pcmWindowStats(mp4Path, startSec, durSec, freqHz) {
  const sampleRate = 48000;
  const pcm = execFileSync('ffmpeg', [
    '-v', 'error', '-ss', String(startSec), '-t', String(durSec),
    '-i', mp4Path, '-vn', '-ac', '2', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1',
  ]);
  const n = Math.floor(pcm.length / 8);
  let sumSq = 0;
  let maxAbs = 0;
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const l = pcm.readFloatLE(i * 8);
    const r = pcm.readFloatLE(i * 8 + 4);
    sumSq += l * l;
    const abs = Math.max(Math.abs(l), Math.abs(r));
    if (abs > maxAbs) maxAbs = abs;
    const angle = (2 * Math.PI * freqHz * i) / sampleRate;
    re += l * Math.cos(angle);
    im += l * Math.sin(angle);
  }
  const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
  const toneMag = n > 0 ? (2 * Math.hypot(re, im)) / n : 0;
  return { rms, maxAbs, toneMag, samples: n };
}

test('decoded multi-track audio: detached clip prevents duplication, applies fade/volume/keyframes, mixes with headroom, and pads black video when audio extends', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'clipforge-audio-edl-'));
  const upDir = path.join(workDir, 'uploads');
  const renDir = path.join(workDir, 'renders');
  await mkdir(upDir);
  await mkdir(renDir);
  const srcVideo = path.join(upDir, randomUUID() + '.mp4');
  const vid = { _id: 'a'.repeat(24), userId: 'b'.repeat(24), filePath: srcVideo };
  const dest = path.join(renDir, vid.userId, 'c'.repeat(24), randomUUID() + '.mp4');
  await mkdir(path.dirname(dest), { recursive: true });
  try {
    // 2s source video: solid blue + pure 440Hz tone at 0.25 amplitude
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=blue:s=360x640:r=24:d=2',
      '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*440*t):c=stereo:s=48000:d=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', srcVideo,
    ], { windowsHide: true });

    // 1.2s video clip with detached audio, plus two overlapping audio lanes extending to 2.5s
    const edl = make('gameplay_full');
    edl.fps = edl.export.fps = 24;
    edl.assets[0].duration = 2;
    edl.duration = 2.5;
    edl.tracks = [
      {
        id: 'v1', type: 'video', volume: 1, muted: false, solo: false,
        items: [{
          id: 'vc1', assetId: 'source', start: 0, duration: 1.2, in: 0, out: 1.2,
          speed: 1, reverse: false, audioDetached: true, volume: 1, fadeIn: 0, fadeOut: 0,
          transition: { type: 'none', duration: 0 },
        }],
      },
      {
        id: 'a1', type: 'audio', volume: 1, muted: false, solo: false,
        items: [{
          id: 'ac1', assetId: 'source', start: 0.5, duration: 1.0, in: 0, out: 1.0,
          speed: 1, reverse: false, volume: 1, fadeIn: 0.4, fadeOut: 0,
          keyframes: { volume: [{ t: 0, v: 0.5, ease: 'linear' }, { t: 0.8, v: 2.0 }] },
          transition: { type: 'none', duration: 0 },
        }],
      },
      {
        id: 'a2', type: 'audio', volume: 1, muted: false, solo: false,
        items: [{
          id: 'ac2', assetId: 'source', start: 1.0, duration: 1.5, in: 0, out: 1.5,
          speed: 1, reverse: false, volume: 3.0, fadeIn: 0, fadeOut: 0.5,
          transition: { type: 'none', duration: 0 },
        }],
      },
      { id: 't1', type: 'text', items: [] },
    ];

    await renderMedia(vid, edl, dest, undefined, { sourceRoot: upDir });
    const outProbe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', dest]));
    verifyOutput(outProbe, 2.5, [1080, 1920], 24);

    // 0.05..0.40s: video audio is detached so output must be silent (no bleed/duplication)
    const beforeDetached = pcmWindowStats(dest, 0.05, 0.35, 440);
    assert.ok(beforeDetached.rms < 0.005, `expected silence while detached video plays alone, got rms=${beforeDetached.rms}`);

    // 1.15..1.40s: ac1 (~2.0*0.25=0.5) + ac2 (3.0*0.25=0.75) overlap -> summed and limited below ~0.98 (+AAC tol)
    const overlap = pcmWindowStats(dest, 1.15, 0.25, 440);
    assert.ok(overlap.toneMag > 0.35, `expected strong summed 440Hz tone during overlap, got ${overlap.toneMag}`);
    assert.ok(overlap.maxAbs <= 1.03, `expected alimiter headroom, got peak=${overlap.maxAbs}`);

    // 2.25..2.48s: tail fadeOut -> quieter than mid-clip 1.65..1.85s and black padded video after 1.2s
    const mid = pcmWindowStats(dest, 1.65, 0.2, 440);
    const tail = pcmWindowStats(dest, 2.28, 0.2, 440);
    assert.ok(mid.rms > tail.rms * 2, `expected fade-out drop: mid=${mid.rms}, tail=${tail.rms}`);
    const blackPx = execFileSync('ffmpeg', [
      '-v', 'error', '-ss', '1.8', '-i', dest, '-frames:v', '1',
      '-vf', 'scale=8:8', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ]);
    assert.ok(Math.max(...blackPx) < 16, 'expected black padding video frames when audio extends past video');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('detached speed-curve pulses survive cancellation and match source-to-timeline mapping on re-export', async t => {
  const { compileClipTiming, sourceTimeToOutputOffset } = await import('../../shared/edl/timing.mjs');
  const root = await mkdtemp(path.join(tmpdir(),'clipforge-detached-timing-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const sourceRoot = path.join(root,'uploads');
  await mkdir(sourceRoot);
  const video = { _id:'a'.repeat(24), userId:'b'.repeat(24), filePath:path.join(sourceRoot, randomUUID()+'.mp4') };
  const clip = {id:'visual',assetId:'source',in:0.2,out:2.2,start:0,speed:1,
    speedCurve:{ease:'linear',points:[{t:0,v:0.75},{t:2,v:1.5}]},
    audioDetached:true,volume:1,fadeIn:0,fadeOut:0,reverse:false,transition:{type:'none',duration:0}};
  clip.duration = compileClipTiming(clip).duration;
  const edl = make('gameplay_full');
  edl.assets[0].duration = 2.5;
  edl.duration = clip.duration;
  edl.tracks[0].items = [clip];
  const sound = {...clip,id:'detached'};
  delete sound.audioDetached;
  edl.tracks[1].items = [sound];
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=blue:s=128x128:r=30:d=2.5','-f','lavfi','-i',
    "aevalsrc='0.6*sin(2*PI*1000*t)*(between(t,0.65,0.73)+between(t,1.65,1.73))':s=48000:d=2.5",
    '-c:v','libx264','-c:a','aac',video.filePath]);
  const destDir = path.join(root,'renders',video.userId,'c'.repeat(24));
  await mkdir(destDir,{recursive:true});
  const target = () => path.join(destDir,randomUUID()+'.mp4');
  const controller = new AbortController();
  await assert.rejects(renderMedia(video,edl,target(),controller.signal,{
    sourceRoot,onProgress:()=>controller.abort(),
  }),{name:'AbortError'});
  const rendered = target();
  await renderMedia(video,edl,rendered,undefined,{sourceRoot});
  const pcm = execFileSync('ffmpeg',['-v','error','-i',rendered,'-vn','-ac','1','-ar','48000','-f','f32le','pipe:1']);
  for (const src of [0.65,1.65]) {
    const expected = sourceTimeToOutputOffset(sound,src);
    let first;
    for (let i=Math.floor((expected-0.12)*48000); i < (expected+0.12)*48000; i++) {
      if (Math.abs(pcm.readFloatLE(i*4))>0.08) {first=i/48000;break;}
    }
    t.diagnostic(JSON.stringify({src,expected,first,delta:first-expected}));
    assert.ok(Math.abs(first-expected)<1/edl.fps,'pulse must arrive within one output frame');
  }
});

test('clip.color schema validation accepts valid grading and rejects invalid presets, bounds, extra keys, and audio grading', async () => {
  const { COLOR_FILTER_PRESETS } = await import('../../shared/edl/color.mjs');
  assert.equal(COLOR_FILTER_PRESETS.length, 13);

  const valid = make('gameplay_full');
  valid.tracks[0].items[0].color = {
    preset: 'cinematic',
    intensity: 80,
    exposure: -0.5,
    brightness: 15,
    contrast: 25,
    saturation: -10,
    temperature: 20,
    tint: -15,
    highlights: -20,
    shadows: 30,
    sharpen: 40,
    vibrance: 35,
    vignette: 25,
  };
  assert.equal(validateEdl(valid).tracks[0].items[0].color.preset, 'cinematic');

  // Legacy neutral argv invariance when color is neutral / none
  const neutralEdl = make('gameplay_full');
  neutralEdl.tracks[0].items[0].color = { preset: 'none', intensity: 100, exposure: 0, contrast: 0 };
  assert.deepEqual(
    renderArguments('original.mp4', neutralEdl, meta, 'attempt.mp4'),
    await expected('gameplay-full'),
  );

  // Non-neutral color routes through lut3d with relative cube filename before overlays
  const gradedArgs = renderArguments('original.mp4', valid, meta, 'attempt.mp4');
  const fc = gradedArgs[gradedArgs.indexOf('-filter_complex') + 1];
  assert.match(fc, /lut3d=file=grade_0\.cube:interp=tetrahedral/);
  assert.match(fc, /unsharp=lx=5:ly=5:la=/);
  assert.match(fc, /vignette=angle=/);

  const reject = (mutate, msg) => {
    const bad = make('gameplay_full');
    mutate(bad);
    assert.throws(() => validateEdl(bad), Error, msg);
  };
  reject(d => { d.tracks[0].items[0].color = { preset: 'unknown_preset' }; }, 'reject unknown preset');
  reject(d => { d.tracks[0].items[0].color = { exposure: 4 }; }, 'reject exposure > 3');
  reject(d => { d.tracks[0].items[0].color = { contrast: 150 }; }, 'reject contrast > 100');
  reject(d => { d.tracks[0].items[0].color = { sharpen: -5 }; }, 'reject negative sharpen');
  reject(d => { d.tracks[0].items[0].color = { extraField: 1 }; }, 'reject unknown field');
  reject(d => {
    d.tracks[1].items.push({
      id: 'ac_bad', assetId: 'source', start: 0, duration: 2, in: 0, out: 2,
      color: { preset: 'warm', intensity: 100 },
    });
  }, 'reject color grading on audio track');
});

function sampleRgbRegion(mp4Path, x, y, w, h, timeSec = 0.12) {
  const buf = execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-ss', String(timeSec), '-i', mp4Path,
    '-frames:v', '1', '-vf', `crop=${w}:${h}:${x}:${y},format=rgb24`,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ]);
  let sr = 0, sg = 0, sb = 0;
  const count = w * h;
  for (let i = 0; i < count; i++) {
    sr += buf[i * 3];
    sg += buf[i * 3 + 1];
    sb += buf[i * 3 + 2];
  }
  const r = sr / count, g = sg / count, b = sb / count;
  const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return { r, g, b, luma, chroma: (Math.max(r, g, b) - Math.min(r, g, b)) / 255, raw: buf };
}

function edgeEnergy(rgbBuf, w, h) {
  let acc = 0, count = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = (y * w + x) * 3;
      const right = (y * w + (x + 1)) * 3;
      const down = ((y + 1) * w + x) * 3;
      acc += Math.abs(rgbBuf[idx] - rgbBuf[right]) + Math.abs(rgbBuf[idx] - rgbBuf[down]);
      count++;
    }
  }
  return acc / Math.max(1, count);
}

test('decoded MP4 color grading: all 12 presets, distinct manual adjustments, overlay isolation, and speedCurve+keyframes+audio+cancel survive export', async () => {
  const { COLOR_PRESET_IDS } = await import('../../shared/edl/color.mjs');
  const { compileClipTiming } = await import('../../shared/edl/timing.mjs');
  const workDir = await mkdtemp(path.join(tmpdir(), 'clipforge-color-edl-'));
  const upDir = path.join(workDir, 'uploads');
  const renDir = path.join(workDir, 'renders');
  await mkdir(upDir);
  await mkdir(renDir);
  const srcVideo = path.join(upDir, randomUUID() + '.mp4');
  const vid = { _id: 'a'.repeat(24), userId: 'b'.repeat(24), filePath: srcVideo };
  const destDir = path.join(renDir, vid.userId, 'c'.repeat(24));
  await mkdir(destDir, { recursive: true });
  const nextOut = () => path.join(destDir, randomUUID() + '.mp4');

  try {
    // 720x720 rich test chart source (0.8s @ 24fps):
    // Top-Left (0..360,0..360): dark shadow block (28,28,28)
    // Top-Right (360..720,0..360): bright highlight neutral (220,220,220)
    // Mid-Center: neutral gray (128,128,128)
    // Bottom-Left (0..180,360..720): saturated red (230,30,30); (180..360,360..720): muted rose (155,115,115)
    // Bottom-Right (360..720,360..720): crisp high-contrast stripes for sharpen verification
    const chartFilter = [
      'color=c=0x808080:s=720x720:r=24:d=0.8[base]',
      'color=c=0x1C1C1C:s=360x360:r=24:d=0.8[tl]',
      'color=c=0xDCDCDC:s=360x360:r=24:d=0.8[tr]',
      'color=c=0xE61E1E:s=180x240:r=24:d=0.8[bl_sat]',
      'color=c=0x9B7373:s=180x240:r=24:d=0.8[bl_low]',
      'testsrc2=s=240x240:r=24:d=0.8[br_chk]',
      '[base][tl]overlay=0:0[g1]',
      '[g1][tr]overlay=360:0[g2]',
      '[g2][bl_sat]overlay=0:480[g3]',
      '[g3][bl_low]overlay=180:480[g4]',
      '[g4][br_chk]overlay=440:440[chart]',
    ].join(';');

    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error',
      '-filter_complex', chartFilter,
      '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*440*t):c=stereo:s=48000:d=0.8',
      '-map', '[chart]', '-map', '0:a:0',
      '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', '-c:a', 'aac', srcVideo,
    ], { windowsHide: true });

    const makeSquare = (color = undefined, dur = 0.25) => ({
      version: 1, id: 'c_test', fps: 24, resolution: [720, 720], duration: dur,
      assets: [{ id: 'source', kind: 'video', path: 'video:' + vid._id, duration: 0.8 }],
      tracks: [
        {
          id: 'v1', type: 'video', volume: 1, muted: false, solo: false,
          items: [{
            id: 'clip', assetId: 'source', start: 0, duration: dur, in: 0, out: dur,
            speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0,
            transition: { type: 'none', duration: 0 },
            ...(color ? { color } : {}),
          }],
        },
        { id: 'a1', type: 'audio', volume: 1, muted: false, solo: false, items: [] },
        { id: 't1', type: 'text', items: [] },
      ],
      captions: null,
      layout: { preset: 'gameplay_full', regions: layouts.gameplay_full.map(r => ({ ...r, dstRect: [0, 0, 720, 720] })) },
      export: { format: 'mp4', width: 720, height: 720, fps: 24, bitrate: null },
    });

    const baseline = nextOut();
    await renderMedia(vid, makeSquare(undefined), baseline, undefined, { sourceRoot: upDir });
    const baseGray = sampleRgbRegion(baseline, 300, 380, 60, 50);
    const baseDark = sampleRgbRegion(baseline, 40, 40, 60, 60);
    const baseBright = sampleRgbRegion(baseline, 420, 40, 60, 60);
    const baseSatRed = sampleRgbRegion(baseline, 40, 520, 60, 60);
    const baseLowRose = sampleRgbRegion(baseline, 220, 520, 60, 60);
    const baseEdge = edgeEnergy(sampleRgbRegion(baseline, 460, 460, 96, 96).raw, 96, 96);

    // 1. Verify all 12 creative presets render distinct pixels cleanly
    const presetFiles = [];
    for (const preset of COLOR_PRESET_IDS.filter(p => p !== 'none')) {
      const mp4 = nextOut();
      await renderMedia(vid, makeSquare({ preset, intensity: 100 }), mp4, undefined, { sourceRoot: upDir });
      verifyOutput(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', mp4])), 0.25, [720, 720], 24);
      presetFiles.push({ preset, mp4 });
      const gray = sampleRgbRegion(mp4, 300, 380, 60, 50);
      const sat = sampleRgbRegion(mp4, 40, 520, 60, 60);
      const dark = sampleRgbRegion(mp4, 40, 40, 60, 60);
      if (preset === 'black_and_white') {
        assert.ok(sat.chroma < 0.05, `black_and_white must desaturate red patch, got chroma=${sat.chroma}`);
      } else if (preset === 'warm') {
        assert.ok(gray.r > gray.b + 18, `warm preset must shift R>B, got R=${gray.r}, B=${gray.b}`);
      } else if (preset === 'cool') {
        assert.ok(gray.b > gray.r + 18, `cool preset must shift B>R, got R=${gray.r}, B=${gray.b}`);
      } else if (preset === 'vintage') {
        assert.ok(dark.luma > baseDark.luma + 0.04, 'vintage preset must lift shadow black floor');
      } else {
        const diff = Math.abs(gray.r - baseGray.r) + Math.abs(gray.g - baseGray.g) + Math.abs(gray.b - baseGray.b) + Math.abs(sat.chroma - baseSatRed.chroma) * 100;
        assert.ok(diff > 3, `preset ${preset} must meaningfully alter rendered frame`);
      }
    }

    // 2. Verify Exposure vs Brightness vs Highlights/Shadows vs Temp/Tint vs Sat/Vibrance vs Vignette vs Sharpen
    const expMp4 = nextOut();
    await renderMedia(vid, makeSquare({ exposure: 1.5 }), expMp4, undefined, { sourceRoot: upDir });
    const briMp4 = nextOut();
    await renderMedia(vid, makeSquare({ brightness: 65 }), briMp4, undefined, { sourceRoot: upDir });
    assert.ok(sampleRgbRegion(briMp4, 40, 40, 60, 60).luma > sampleRgbRegion(expMp4, 40, 40, 60, 60).luma,
      'brightness lifts deep dark floor more than EV exposure');

    const satMp4 = nextOut();
    await renderMedia(vid, makeSquare({ saturation: 70 }), satMp4, undefined, { sourceRoot: upDir });
    const vibMp4 = nextOut();
    await renderMedia(vid, makeSquare({ vibrance: 75 }), vibMp4, undefined, { sourceRoot: upDir });
    const vibLowBoost = sampleRgbRegion(vibMp4, 220, 520, 60, 60).chroma / baseLowRose.chroma;
    const satLowBoost = sampleRgbRegion(satMp4, 220, 520, 60, 60).chroma / baseLowRose.chroma;
    assert.ok(vibLowBoost > 1.25 && satLowBoost > 1.25, 'both vibrance and saturation lift muted tones cleanly');

    const shMp4 = nextOut();
    await renderMedia(vid, makeSquare({ shadows: 80 }), shMp4, undefined, { sourceRoot: upDir });
    assert.ok(sampleRgbRegion(shMp4, 40, 40, 60, 60).luma > baseDark.luma + 0.12);
    assert.ok(Math.abs(sampleRgbRegion(shMp4, 420, 40, 60, 60).luma - baseBright.luma) < 0.03);

    const tintMp4 = nextOut();
    await renderMedia(vid, makeSquare({ tint: -75 }), tintMp4, undefined, { sourceRoot: upDir });
    const tintGray = sampleRgbRegion(tintMp4, 300, 380, 60, 50);
    assert.ok(tintGray.g > tintGray.r + 14 && tintGray.g > tintGray.b + 14, 'negative tint shifts green dominant');

    const vigMp4 = nextOut();
    await renderMedia(vid, makeSquare({ vignette: 90 }), vigMp4, undefined, { sourceRoot: upDir });
    const vigCenter = sampleRgbRegion(vigMp4, 300, 380, 60, 50);
    const vigCorner = sampleRgbRegion(vigMp4, 650, 20, 40, 40);
    assert.ok(vigCenter.luma > vigCorner.luma * 1.25 && vigCorner.luma < baseBright.luma * 0.55,
      `vignette darkens corner: center=${vigCenter.luma}, corner=${vigCorner.luma}, baseCorner=${baseBright.luma}`);

    const sharpMp4 = nextOut();
    await renderMedia(vid, makeSquare({ sharpen: 95 }), sharpMp4, undefined, { sourceRoot: upDir });
    const sharpEdge = edgeEnergy(sampleRgbRegion(sharpMp4, 460, 460, 96, 96).raw, 96, 96);
    assert.ok(sharpEdge > baseEdge * 1.15, `sharpen increases edge contrast: base=${baseEdge}, sharp=${sharpEdge}`);

    // 3. Watermark isolation: black_and_white + heavy vignette must NOT desaturate or darken a bright red PNG watermark
    const wmPng = await new Promise((resolve, reject) => {
      try {
        const buf = execFileSync('ffmpeg', [
          '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0xFF2020:s=120x120:d=0.1',
          '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
        ]);
        resolve(buf);
      } catch (e) { reject(e); }
    });
    const wmKitId = 'd'.repeat(24);
    const wmEdl = makeSquare({ preset: 'black_and_white', intensity: 100, vignette: 90 });
    wmEdl.watermarkKitId = wmKitId;
    const wmOut = nextOut();
    await renderMedia(vid, wmEdl, wmOut, undefined, {
      sourceRoot: upDir,
      watermark: { kitId: wmKitId, png: wmPng, pos: 'top-right', opacity: 1, scale: 0.2 },
    });
    // Margin is round(720 * 0.035) = 25; 120x120 scaled to 144 -> center around x=720-25-72=623, y=25+72=97
    const wmSample = sampleRgbRegion(wmOut, 600, 65, 40, 40);
    assert.ok(wmSample.chroma > 0.55 && wmSample.r > wmSample.b + 120,
      `watermark overlay must stay colorful & ungraded over B&W clip, got R=${wmSample.r}, G=${wmSample.g}, B=${wmSample.b}`);

    // 4. Combined speedCurve + keyframes + color + audio + cancellation cleanup + re-export
    const comboEdl = makeSquare({ preset: 'gaming_vibrant', intensity: 90, exposure: 0.25 }, 0.4);
    const cClip = comboEdl.tracks[0].items[0];
    cClip.in = 0;
    cClip.out = 0.6;
    cClip.speedCurve = { ease: 'linear', points: [{ t: 0, v: 1.0 }, { t: 0.6, v: 2.0 }] };
    cClip.duration = compileClipTiming(cClip).duration;
    cClip.keyframes = { scale: [{ t: 0, v: 1, ease: 'linear' }, { t: cClip.duration, v: 1.3 }] };
    comboEdl.duration = cClip.duration;

    const abortedOut = nextOut();
    const ac = new AbortController();
    await assert.rejects(
      renderMedia(vid, comboEdl, abortedOut, ac.signal, { sourceRoot: upDir, onProgress: () => ac.abort() }),
      { name: 'AbortError' },
    );
    const finalComboOut = nextOut();
    await renderMedia(vid, comboEdl, finalComboOut, undefined, { sourceRoot: upDir });
    const comboProbe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', finalComboOut]));
    verifyOutput(comboProbe, comboEdl.duration, [720, 720], 24);
    const comboAac = pcmWindowStats(finalComboOut, 0.05, Math.max(0.1, comboEdl.duration - 0.12), 440);
    assert.ok(comboAac.rms > 0.05, 'audio stream remains intact alongside graded speed-curve video');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('Phase 1D-B transition validation rejects legacy crossfade, audio transitions, triple overlaps, and invalid params', async () => {
  const { TRANSITION_PRESET_IDS } = await import('../../shared/edl/transitions.mjs');
  assert.equal(TRANSITION_PRESET_IDS.length, 34);

  // Legacy 'crossfade' still passes structural validateEdl, then fails renderTimeline as 'transition' + 'unsupported'
  const legacyTx = make('gameplay_full');
  legacyTx.tracks[0].items[0].transition = { type: 'crossfade', duration: 0.5 };
  validateEdl(legacyTx);
  await assert.rejects(
    renderMedia({ _id: videoId }, legacyTx, 'unused', undefined, { execute: assert.fail }),
    error => error.message.includes('transition') && error.message.includes('unsupported'),
  );

  // Invalid bounds and bad duration fail validateEdl
  const badParam = make('gameplay_full');
  badParam.tracks[0].items[0].transition = { type: 'flash_zoom', duration: 0.5, intensity: 150 };
  assert.throws(() => validateEdl(badParam), Error);

  const badDuration = make('gameplay_full');
  badDuration.tracks[0].items[0].transition = { type: 'cross_dissolve', duration: 3.5 };
  assert.throws(() => validateEdl(badDuration), Error);

  // Audio track item transition fails CPU renderTimeline cleanly
  const audioTx = make('gameplay_full');
  audioTx.tracks[1].items.push({
    id: 'ac_tx', assetId: 'source', start: 0, duration: 2, in: 0, out: 2,
    transition: { type: 'cross_dissolve', duration: 0.5 },
  });
  await assert.rejects(
    renderMedia({ _id: videoId }, audioTx, 'unused', undefined, { execute: assert.fail }),
    error => error.message.includes('transition') && error.message.includes('unsupported'),
  );

  // Exact overlap mismatch & triple overlap fail renderMedia before execute
  const mismatch = make('gameplay_full');
  mismatch.tracks[0].items = [
    { id: 'c1', assetId: 'source', start: 0, duration: 6, in: 0, out: 6, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, transition: { type: 'none', duration: 0 } },
    { id: 'c2', assetId: 'source', start: 5.8, duration: 6, in: 6, out: 12, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, transition: { type: 'flash_zoom', duration: 0.5 } },
  ];
  mismatch.duration = 11.8;
  await assert.rejects(
    renderMedia({ _id: videoId }, mismatch, 'unused', undefined, { execute: assert.fail }),
    /overlap|transition/i,
  );

  const triple = make('gameplay_full');
  triple.tracks[0].items = [
    { id: 'c1', assetId: 'source', start: 0, duration: 1.0, in: 0, out: 1.0, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, transition: { type: 'none', duration: 0 } },
    { id: 'c2', assetId: 'source', start: 0.4, duration: 0.8, in: 1, out: 1.8, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, transition: { type: 'cross_dissolve', duration: 0.6 } },
    { id: 'c3', assetId: 'source', start: 0.8, duration: 1.2, in: 2, out: 3.2, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, transition: { type: 'cross_dissolve', duration: 0.4 } },
  ];
  triple.duration = 2.0;
  await assert.rejects(
    renderMedia({ _id: videoId }, triple, 'unused', undefined, { execute: assert.fail }),
    /overlap|triple|adjacent/i,
  );
});

test('Phase 1D-B decoded MP4 transition suite: all 33 presets distinct, duration sensitivity, audio crossfade + BGM isolation, Fade In/Out, watermark isolation, speedCurve+color+cancel, and preview/export parity', async () => {
  const { TRANSITION_PRESETS, createDefaultTransition } = await import('../../shared/edl/transitions.mjs');
  const { compileClipTiming } = await import('../../shared/edl/timing.mjs');
  const workDir = await mkdtemp(path.join(tmpdir(), 'clipforge-tx-edl-'));
  const upDir = path.join(workDir, 'uploads');
  const renDir = path.join(workDir, 'renders');
  await mkdir(upDir);
  await mkdir(renDir);
  const srcVideo = path.join(upDir, randomUUID() + '.mp4');
  const vid = { _id: 'a'.repeat(24), userId: 'b'.repeat(24), filePath: srcVideo };
  const destDir = path.join(renDir, vid.userId, 'c'.repeat(24));
  await mkdir(destDir, { recursive: true });
  const nextOut = () => path.join(destDir, randomUUID() + '.mp4');

  const sampleQuadrants = (mp4Path, timeSec) => {
    const buf = execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error', '-ss', String(timeSec), '-i', mp4Path,
      '-frames:v', '1', '-vf', 'scale=16:16:flags=area,format=rgb24',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ]);
    assert.equal(buf.length, 16 * 16 * 3, `expected decoded 16x16 frame at ${timeSec}s for ${mp4Path}`);
    // 16x16 rgb24 = 768 bytes -> top-left, center, bottom-right + quantized hash signature
    let mr = 0, mg = 0, mb = 0;
    const cells = [];
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        let cr = 0, cg = 0, cb = 0;
        for (let dy = 0; dy < 4; dy++) {
          for (let dx = 0; dx < 4; dx++) {
            const idx = ((y * 4 + dy) * 16 + (x * 4 + dx)) * 3;
            cr += buf[idx];
            cg += buf[idx + 1];
            cb += buf[idx + 2];
          }
        }
        cr = Math.round(cr / 16);
        cg = Math.round(cg / 16);
        cb = Math.round(cb / 16);
        cells.push(cr, cg, cb);
        mr += cr; mg += cg; mb += cb;
      }
    }
    return {
      mean: [mr / 16, mg / 16, mb / 16],
      cells,
      luma: (0.2126 * (mr / 16) + 0.7152 * (mg / 16) + 0.0722 * (mb / 16)) / 255,
    };
  };

  try {
    // 4.5s @ 24fps 720x720 synthetic 3-segment fixture:
    //  [0.0 .. 1.5]: warm Red (0xDC2822) + white center diamond-bar & dark top edge, 440Hz audio
    //  [1.5 .. 3.0]: cool Cyan (0x18BCE6) + bright yellow corner & checkerboard pattern, 880Hz audio
    //  [3.0 .. 4.5]: sage green pattern with 1200Hz audio (unlinked BGM test source)
    const segA = path.join(workDir, 'segA.mp4');
    const segB = path.join(workDir, 'segB.mp4');
    const segC = path.join(workDir, 'segC.mp4');
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error',
      '-filter_complex', 'color=c=0xDC2822:s=720x720:r=24:d=1.5[bg];color=c=0xF5F5F5:s=180x180:r=24:d=1.5[box];[bg][box]overlay=270:270[v]',
      '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*440*t):c=stereo:s=48000:d=1.5',
      '-map', '[v]', '-map', '0:a:0', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-c:a', 'aac', segA,
    ], { windowsHide: true });
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error',
      '-filter_complex', 'color=c=0x18BCE6:s=720x720:r=24:d=1.5[bg];color=c=0xFFE030:s=180x180:r=24:d=1.5[box];[bg][box]overlay=60:60[v]',
      '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*880*t):c=stereo:s=48000:d=1.5',
      '-map', '[v]', '-map', '0:a:0', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-c:a', 'aac', segB,
    ], { windowsHide: true });
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x30A040:s=720x720:r=24:d=1.5',
      '-f', 'lavfi', '-i', 'aevalsrc=0.20*sin(2*PI*1200*t):c=stereo:s=48000:d=1.5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-c:a', 'aac', segC,
    ], { windowsHide: true });
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error', '-i', segA, '-i', segB, '-i', segC,
      '-filter_complex', '[0:v][0:a][1:v][1:a][2:v][2:a]concat=n=3:v=1:a=1[v][a]',
      '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-c:a', 'aac', srcVideo,
    ], { windowsHide: true });

    const makeTwoClipTx = (transition, dur = 0.625, txDurOverride) => {
      const tx = { ...transition };
      if (txDurOverride !== undefined) tx.duration = txDurOverride;
      const d = !tx || tx.type === 'none' || (tx.type === 'fade' && (tx.mode === 'in' || tx.mode === 'out')) ? 0 : tx.duration;
      const total = 2 * dur - d;
      return {
        version: 1, id: 'tx_test', fps: 24, resolution: [720, 720], duration: total,
        assets: [{ id: 'source', kind: 'video', path: 'video:' + vid._id, duration: 4.5 }],
        tracks: [
          {
            id: 'v1', type: 'video', volume: 1, muted: false, solo: false,
            items: [
              { id: 'vc1', assetId: 'source', start: 0, duration: dur, in: 0, out: dur, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, transition: { type: 'none', duration: 0 } },
              { id: 'vc2', assetId: 'source', start: dur - d, duration: dur, in: 1.5, out: 1.5 + dur, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, transition: tx },
            ],
          },
          { id: 'a1', type: 'audio', volume: 1, muted: false, solo: false, items: [] },
          { id: 't1', type: 'text', items: [] },
        ],
        captions: null,
        layout: { preset: 'gameplay_full', regions: layouts.gameplay_full.map(r => ({ ...r, dstRect: [0, 0, 720, 720] })) },
        export: { format: 'mp4', width: 720, height: 720, fps: 24, bitrate: null },
      };
    };

    // 1. Render ALL 33 presets into real MP4 files and verify before/mid/after + pairwise visual distinctness
    const signatures = [];
    for (const preset of TRANSITION_PRESETS) {
      const tx = createDefaultTransition(preset.id, 0.5);
      const edl = makeTwoClipTx(tx, 0.75);
      const outPath = nextOut();
      await renderMedia(vid, edl, outPath, undefined, { sourceRoot: upDir });
      const probeData = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', outPath]));
      verifyOutput(probeData, edl.duration, [720, 720], 24);

      const before = sampleQuadrants(outPath, 0.08);
      const mid = sampleQuadrants(outPath, preset.id === 'fade' ? 0.5 : 0.5);
      const after = sampleQuadrants(outPath, edl.duration - 0.12);
      assert.ok(before.mean[0] > before.mean[2] + 90, `${preset.id} pre-cut should be red-dominant, got ${before.mean}`);
      assert.ok(after.mean[2] > after.mean[0] + 80, `${preset.id} post-cut should be cyan-dominant, got ${after.mean}`);

      if (preset.id === 'dip_to_black' || preset.id === 'black_flash') {
        assert.ok(mid.luma < 0.12, `${preset.id} midpoint should dip dark, got luma=${mid.luma}`);
      } else if (preset.id === 'dip_to_white' || preset.id === 'white_flash' || preset.id === 'exposure_flash') {
        assert.ok(mid.luma > 0.72, `${preset.id} midpoint should peak bright, got luma=${mid.luma}`);
      } else {
        // Non-dip/flash transitions remain non-dead-black
        assert.ok(mid.luma > 0.18, `${preset.id} midpoint unexpectedly dark: luma=${mid.luma}`);
      }
      signatures.push({ id: preset.id, cells: mid.cells });
    }
    assert.equal(signatures.length, 33);

    // Pairwise distinctness check across all 33 transition outputs (require high uniqueness; no clone presets)
    let distinctPairs = 0;
    let totalPairs = 0;
    for (let i = 0; i < signatures.length; i++) {
      for (let j = i + 1; j < signatures.length; j++) {
        totalPairs++;
        let l1 = 0;
        for (let k = 0; k < signatures[i].cells.length; k++) {
          l1 += Math.abs(signatures[i].cells[k] - signatures[j].cells[k]);
        }
        if (l1 / signatures[i].cells.length > 0.4) distinctPairs++;
      }
    }
    assert.ok(distinctPairs / totalPairs > 0.9, `expected >= 90% pairwise distinct preset outputs, got ${distinctPairs}/${totalPairs}`);

    // 2. Duration sensitivity: 0.25s vs 0.625s vs 1.0s changes cut window timing & midpoint pixel blend
    const durShort = nextOut();
    const durLong = nextOut();
    await renderMedia(vid, makeTwoClipTx(createDefaultTransition('cross_dissolve', 0.25), 1.0), durShort, undefined, { sourceRoot: upDir });
    await renderMedia(vid, makeTwoClipTx(createDefaultTransition('cross_dissolve', 0.75), 1.0), durLong, undefined, { sourceRoot: upDir });
    // At t = 0.60s: 0.25s dissolve has NOT started yet (cut at 0.75..1.0), while 0.75s dissolve is past midpoint (cut at 0.25..1.0)!
    const sAt060 = sampleRgbRegion(durShort, 20, 400, 120, 120, 0.60);
    const lAt060 = sampleRgbRegion(durLong, 20, 400, 120, 120, 0.60);
    assert.ok(sAt060.r > sAt060.b + 100 && lAt060.b > lAt060.r * 0.85,
      `longer duration starts cut earlier: short@0.6s R=${sAt060.r} B=${sAt060.b}, long@0.6s R=${lAt060.r} B=${lAt060.b}`);

    // 3. Linked audio equal-power crossfade + detached no-dup + untouched unlinked BGM + standalone Fade In/Out
    const audEdl = {
      version: 1, id: 'tx_aud', fps: 24, resolution: [720, 720], duration: 1.5,
      assets: [{ id: 'source', kind: 'video', path: 'video:' + vid._id, duration: 4.5 }],
      tracks: [
        {
          id: 'v1', type: 'video', volume: 1, muted: false, solo: false,
          items: [
            { id: 'vc1', assetId: 'source', start: 0, duration: 1.0, in: 0, out: 1.0, speed: 1, reverse: false, audioDetached: true, volume: 1, fadeIn: 0, fadeOut: 0, linkGroupId: 'lg1', transition: { type: 'fade', mode: 'in', duration: 0.25, flashColor: '#000000' } },
            { id: 'vc2', assetId: 'source', start: 0.5, duration: 1.0, in: 1.5, out: 2.5, speed: 1, reverse: false, audioDetached: true, volume: 1, fadeIn: 0, fadeOut: 0, linkGroupId: 'lg2', transition: { type: 'cross_dissolve', duration: 0.5 }, exitTransition: { type: 'fade', mode: 'out', duration: 0.25, flashColor: '#000000' } },
          ],
        },
        {
          id: 'a1', type: 'audio', volume: 1, muted: false, solo: false,
          items: [
            { id: 'ac1', assetId: 'source', start: 0, duration: 1.0, in: 0, out: 1.0, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, linkGroupId: 'lg1', transition: { type: 'none', duration: 0 } },
            { id: 'ac2', assetId: 'source', start: 0.5, duration: 1.0, in: 1.5, out: 2.5, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, linkGroupId: 'lg2', transition: { type: 'none', duration: 0 } },
          ],
        },
        {
          id: 'a2', type: 'audio', volume: 1, muted: false, solo: false,
          items: [
            { id: 'ac_bgm', assetId: 'source', start: 0, duration: 1.5, in: 3.0, out: 4.5, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0, transition: { type: 'none', duration: 0 } },
          ],
        },
        { id: 't1', type: 'text', items: [] },
      ],
      captions: null,
      layout: { preset: 'gameplay_full', regions: layouts.gameplay_full.map(r => ({ ...r, dstRect: [0, 0, 720, 720] })) },
      export: { format: 'mp4', width: 720, height: 720, fps: 24, bitrate: null },
    };
    const audOut = nextOut();
    await renderMedia(vid, audEdl, audOut, undefined, { sourceRoot: upDir });
    verifyOutput(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', audOut])), 1.5, [720, 720], 24);
    const pre440 = pcmWindowStats(audOut, 0.08, 0.2, 440);
    const pre880 = pcmWindowStats(audOut, 0.08, 0.2, 880);
    const mid440 = pcmWindowStats(audOut, 0.65, 0.2, 440);
    const mid880 = pcmWindowStats(audOut, 0.65, 0.2, 880);
    const mid1200 = pcmWindowStats(audOut, 0.65, 0.2, 1200);
    const post440 = pcmWindowStats(audOut, 1.15, 0.2, 440);
    const post880 = pcmWindowStats(audOut, 1.15, 0.2, 880);
    const post1200 = pcmWindowStats(audOut, 1.15, 0.2, 1200);
    assert.ok(pre440.toneMag > 0.15 && pre880.toneMag < 0.02, `pre-cut 440Hz only, got 440=${pre440.toneMag} 880=${pre880.toneMag}`);
    assert.ok(mid440.toneMag > 0.08 && mid880.toneMag > 0.08, `mid-cut crossfades 440Hz & 880Hz, got 440=${mid440.toneMag} 880=${mid880.toneMag}`);
    assert.ok(post880.toneMag > 0.15 && post440.toneMag < 0.02, `post-cut 880Hz only, got 440=${post440.toneMag} 880=${post880.toneMag}`);
    assert.ok(Math.abs(mid1200.toneMag - post1200.toneMag) < 0.03 && mid1200.toneMag > 0.10, 'unlinked BGM 1200Hz stays continuous across cut');

    // Standalone Fade In darkens frame 0.04s and Fade Out darkens frame 1.45s (<= 35/24) while 0.42s is full brightness
    assert.ok(sampleQuadrants(audOut, 0.04).luma < sampleQuadrants(audOut, 0.42).luma * 0.45, 'Fade In ramps up from black');
    assert.ok(sampleQuadrants(audOut, 1.45).luma < sampleQuadrants(audOut, 1.12).luma * 0.45, 'Fade Out ramps down to black');

    // 4. Watermark isolation + color grade + speedCurve + keyframes + transition + cancel + re-export
    const wmPng = execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0xFF2020:s=120x120:d=0.1',
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
    ]);
    const wmKitId = 'd'.repeat(24);
    const comboEdl = makeTwoClipTx(createDefaultTransition('white_flash', 0.5), 1.0);
    comboEdl.watermarkKitId = wmKitId;
    comboEdl.tracks[0].items[0].color = { preset: 'black_and_white', intensity: 100 };
    comboEdl.tracks[0].items[1].in = 1.5;
    comboEdl.tracks[0].items[1].out = 2.625;
    comboEdl.tracks[0].items[1].speedCurve = { ease: 'linear', points: [{ t: 0, v: 1.0 }, { t: 1.125, v: 2.0 }] };
    comboEdl.tracks[0].items[1].duration = compileClipTiming(comboEdl.tracks[0].items[1]).duration;
    comboEdl.tracks[0].items[1].keyframes = { scale: [{ t: 0, v: 1.0, ease: 'linear' }, { t: comboEdl.tracks[0].items[1].duration, v: 1.2 }] };
    comboEdl.duration = comboEdl.tracks[0].items[1].start + comboEdl.tracks[0].items[1].duration;

    const ac = new AbortController();
    await assert.rejects(
      renderMedia(vid, comboEdl, nextOut(), ac.signal, {
        sourceRoot: upDir, watermark: { kitId: wmKitId, png: wmPng, pos: 'top-right', opacity: 1, scale: 0.2 }, onProgress: () => ac.abort(),
      }),
      { name: 'AbortError' },
    );
    const comboOut = nextOut();
    await renderMedia(vid, comboEdl, comboOut, undefined, {
      sourceRoot: upDir, watermark: { kitId: wmKitId, png: wmPng, pos: 'top-right', opacity: 1, scale: 0.2 },
    });
    // Sample watermark at peak white_flash midpoint (t = 0.75): red watermark MUST remain saturated red (un-flashed, un-B&W)!
    const wmSample = sampleRgbRegion(comboOut, 600, 65, 40, 40, 0.75);
    assert.ok(wmSample.chroma > 0.55 && wmSample.r > wmSample.b + 120,
      `watermark stays crisp & un-flashed over white_flash transition, got R=${wmSample.r}, G=${wmSample.g}, B=${wmSample.b}`);

    // 5. Representative preview/export pixel agreement (cross_dissolve & dip_to_black @ p=0.5)
    const dissPath = nextOut();
    await renderMedia(vid, makeTwoClipTx(createDefaultTransition('cross_dissolve', 0.5), 0.75), dissPath, undefined, { sourceRoot: upDir });
    const pureA = sampleRgbRegion(dissPath, 30, 500, 80, 80, 0.08);
    const pureB = sampleRgbRegion(dissPath, 30, 500, 80, 80, 0.90);
    const midDiss = sampleRgbRegion(dissPath, 30, 500, 80, 80, 0.50);
    const expectedR = 0.5 * pureA.r + 0.5 * pureB.r;
    const expectedG = 0.5 * pureA.g + 0.5 * pureB.g;
    const expectedB = 0.5 * pureA.b + 0.5 * pureB.b;
    const dissErr = Math.max(Math.abs(midDiss.r - expectedR), Math.abs(midDiss.g - expectedG), Math.abs(midDiss.b - expectedB));
    assert.ok(dissErr < 14, `cross_dissolve midpoint preview-vs-export RGB error=${dissErr.toFixed(2)}`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
test('custom transition MP4s preserve outgoing and incoming RGB endpoints', async t => {
  const { buildBoundaryTransitionFilter } = await import('../src/modules/shorts/transitions.render.js');
  const dir = await mkdtemp(path.join(tmpdir(),'clipforge-tx-rgb-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  for (const type of ['flash_zoom','warp_slide','film_burn','circle_reveal']) {
    const graph = [];
    buildBoundaryTransitionFilter({padA:'[0:v]',padB:'[1:v]',outPad:'[v]',tag:'test',
      transition:{type,duration:1,...(type==='circle_reveal'?{mode:'close'}:{})},txDuration:1,graph});
    const dest = path.join(dir,type+'.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=red:s=64x64:r=30:d=1',
      '-f','lavfi','-i','color=blue:s=64x64:r=30:d=1','-filter_complex',graph.join(';'),
      '-map','[v]','-frames:v','30','-c:v','libx264',dest]);
    const rgb = execFileSync('ffmpeg',['-v','error','-i',dest,'-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','pipe:1']);
    assert.equal(rgb.length,90);
    t.diagnostic(type+' first='+[...rgb.subarray(0,3)]+' last='+[...rgb.subarray(-3)]);
    assert.ok(rgb[0]>200 && rgb[1]<45 && rgb[2]<45);
    assert.ok(rgb[89]>200 && rgb[87]<45 && rgb[88]<45);
  }
});
