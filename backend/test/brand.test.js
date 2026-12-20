import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import test, { before,after } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const database = 'clipforge_brand_test_' + randomUUID().replaceAll('-','');
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/'+database;
process.env.CLIPFORGE_QUEUE_PREFIX = database;
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();
const { app } = await import('../src/app.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { User } = await import('../src/models/user.js');
const { BrandKit } = await import('../src/models/brand.js');
const { Video, VideoLease } = await import('../src/models/media.js');
const { Edit, Short } = await import('../src/models/shorts.js');
const { deleteVideoForUser } = await import('../src/modules/videos/videos.delete.js');
const { claimVideoLease, releaseVideoLease, renewVideoLease, recoverStaleVideoLease } = await import('../src/jobs/videoLease.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { pngDimensions, normalizeLogo } = await import('../src/modules/brand/brand.media.js');
const { renderMedia, verifyOutput } = await import('../src/modules/shorts/shorts.media.js');
const { processRender } = await import('../src/jobs/renderWorker.js');
const { shortEdl } = await import('../src/modules/shorts/edl.js');
let owner,auth,foreign,source,video;
const api = '/api/brand';
const fields = {name:'Test brand',colors:['#2244EE','#AA3411'],watermark:{pos:'top-right',opacity:.5,scale:.2}};
const ffmpeg = (args,input) => execFileSync('ffmpeg',['-v','error',...args],{input,windowsHide:true,maxBuffer:8e6});
const png = () => ffmpeg(['-f','lavfi','-i','color=red:s=640x320','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']);
before(async () => {
  await mongoose.connect(process.env.MONGO_URI,{serverSelectionTimeoutMS:3000});
  await Short.init();
  const users = await User.create(['owner','foreign'].map(name => ({name,email:name+'@test.example',passwordHash:'unused'})));
  [owner] = users;
  [auth,foreign] = await Promise.all(users.map(async user => ({Authorization:'Bearer '+await signAccessToken(user.id)})));
  await mkdir(mediaRoot,{recursive:true});
  source = path.join(mediaRoot,randomUUID()+'.mp4');
  ffmpeg(['-f','lavfi','-i','color=red:s=160x90:d=1','-f','lavfi','-i','color=blue:s=160x90:d=1',
    '-f','lavfi','-i','aevalsrc=0.1*sin(2*PI*440*t):c=stereo:s=48000:d=2',
    '-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map','[v]','-map','2:a','-c:v','libx264','-c:a','aac',source]);
  video = await Video.create({userId:owner.id,title:'Brand test',sourceType:'upload',filePath:source});
});
after(async () => {
  try {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
    if (source) await unlink(source).catch(() => {});
    if (owner) {
      const renderDir = path.join(path.resolve(mediaRoot, '..', 'renders'), owner.id);
      const { rm } = await import('node:fs/promises');
      await rm(renderDir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

test('brand CRUD and PNG responses are private and normalized bytes stay within BSON budgets', async () => {
  const created = (await request(app).post(api+'/kits').set(auth).send(fields).expect(201)).body.kit;
  const endpoint = api+'/kits/'+created.id;
  for (const method of ['get','patch','delete']) await request(app)[method](endpoint).set(foreign).expect(404);
  await request(app).patch(endpoint).set(auth).send({...fields,watermark:{...fields.watermark,scale:.3}}).expect(400);
  await request(app).patch(endpoint).set(auth).send({...fields,name:'Updated'}).expect(200);
  const upload = (bytes,header = auth) => request(app).put(endpoint+'/logo').set(header).attach('logo',bytes,'logo.png');
  await upload(png(),foreign).expect(404);
  await upload(Buffer.alloc(1024*1024+1)).expect(413);
  await upload(Buffer.alloc(1024*1024)).expect(422);
  const original = png();
  await upload(original.subarray(0,original.length-20)).expect(422);
  const random = ffmpeg(['-f','rawvideo','-pix_fmt','rgb24','-s','512x512','-i','pipe:0','-frames:v','1',
    '-c:v','png','-f','image2pipe','pipe:1'],randomBytes(512*512*3));
  assert.ok(random.length < 1024*1024);
  await assert.rejects(normalizeLogo(random),{status:413});
  await upload(original).expect(200);
  await request(app).get(endpoint+'/logo').set(foreign).expect(404);
  const logo = await request(app).get(endpoint+'/logo').set(auth).expect(200);
  assert.deepEqual(pngDimensions(logo.body),{width:512,height:256});
  assert.equal(logo.body[25],6); // PNG truecolor with alpha.
  assert.ok(logo.body.length <= 512*1024);
  for(const target of [endpoint,api+'/kits']) {
    const {body} = await request(app).get(target).set(auth).expect(200);
    assert.ok(!JSON.stringify(body).includes('logoPng'));
    assert.equal((body.kit ?? body.kits[0]).hasLogo,true);
  }
  assert.deepEqual((await request(app).get(api+'/kits').set(foreign)).body.kits,[]);
  const stored = await BrandKit.findOne({userId:owner.id,_id:created.id}).select('+logoPng');
  assert.ok(mongoose.mongo.BSON.calculateObjectSize(stored.toObject()) < 1024*1024);
  await request(app).delete(endpoint).set(auth).expect(204);
  await request(app).get(endpoint+'/logo').set(auth).expect(404);
});

test('thumbnail endpoint rejects foreign and out-of-range frames and renders all three templates as PNG', async () => {
  const input = {videoId:video.id,seconds:1.25,template:'clutch',title:'TEST %{pts}'};
  const render = (data,headers = auth) => request(app).post(api+'/thumbnail').set(headers).send(data);
  await render(input,foreign).expect(404);
  await render({...input,seconds:2}).expect(422);
  await render({...input,template:'unknown'}).expect(400);
  for (const [template,y] of [['clutch',536],['highlight',30],['versus',565]]) {
    const {body} = await render({...input,template}).expect('Content-Type',/image\/png/).expect(200);
    assert.deepEqual(pngDimensions(body),{width:1280,height:720});
    const rgb = ffmpeg(['-f','png_pipe','-i','pipe:0','-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],body);
    const pixel = (x,y) => [...rgb.subarray((y*1280+x)*3,(y*1280+x)*3+3)];
    const [r,g,b] = pixel(500,350);
    assert.ok(b>230 && r<20 && g<20,'chosen blue source frame');
    let white=0;
    for(let row=y;row<y+100;row++) for(let x=350;x<930;x++) {
      const i=(row*1280+x)*3;
      if(rgb[i]>230 && rgb[i+1]>230 && rgb[i+2]>230) white++;
    }
    assert.ok(white>400,'rendered headline');
  }
});

async function thumbnailWithKit(template,colors) {
  const { body:{kit} } = await request(app).post(api+'/kits').set(auth).send({...fields,colors}).expect(201);
  const { body } = await request(app).post(api+'/thumbnail').set(auth)
    .send({videoId:video.id,kitId:kit.id,seconds:1.25,template,title:'CONTRAST'}).expect(200);
  assert.deepEqual(pngDimensions(body),{width:1280,height:720});
  const pixels = ffmpeg(['-f','png_pipe','-i','pipe:0','-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],body);
  return (x,y) => [...pixels.subarray((y*1280+x)*3,(y*1280+x)*3+3)];
}

test('HIGHLIGHT decodes black text on bright green and white text on a dark banner', async () => {
  for (const [color,white] of [['#00FF00',false],['#102030',true]]) {
    const pixel = await thumbnailWithKit('highlight',[color]);
    const banner = pixel(40,40);
    if (white) assert.ok(banner.every(channel => channel>6 && channel<55), banner);
    else assert.ok(banner[1]>245 && banner[0]<8 && banner[2]<8, banner);
    let blackPixels=0, whitePixels=0;
    for(let y=30;y<110;y++) for(let x=380;x<900;x++) {
      const channels = pixel(x,y);
      if (channels.every(channel => channel<5)) blackPixels++;
      if (channels.every(channel => channel>245)) whitePixels++;
    }
    console.log('HIGHLIGHT',color,JSON.stringify({banner,blackPixels,whitePixels}));
    assert.ok((white ? whitePixels : blackPixels)>900);
    assert.equal(white ? blackPixels : whitePixels,0);
  }
});

test('Versus decodes distinct bands for identical and near-identical kit colors', async () => {
  for (const colors of [['#942A46','#942A46'],['#2244EE','#2345ED']]) {
    const pixel = await thumbnailWithKit('versus',colors);
    const left = pixel(40,200), right = pixel(1240,200);
    console.log('Versus',colors.join('/'),JSON.stringify({left,right}));
    assert.ok(left.some((channel,index) => Math.abs(channel-right[index])>=40));
    if (colors[0] === '#942A46') {
      assert.ok(left[0]>100 && right[0]>200 && right[1]>200,'monochrome fallback for a matching preset color');
    } else {
      assert.ok(left[2]>180 && right[0]>100 && right[1]<65,'contrasting preset right band');
    }
  }
});

test('all 15 brand templates persist per owner; legacy writes and invalid replacements preserve customization', async () => {
  const { BRAND_TEMPLATES, createTemplateState } = await import('../../shared/brandTemplates.mjs');
  assert.equal(BRAND_TEMPLATES.length,15);
  const post = data => request(app).post(api+'/kits').set(auth).send({...fields,...data});
  const legacy = (await post({}).expect(201)).body.kit;
  assert.equal(legacy.template,undefined);
  let endpoint;
  let saved;
  for (const preset of BRAND_TEMPLATES) {
    saved = createTemplateState(preset);
    saved.content[preset.supportedFields[0]] = 'Owner customization';
    saved.colors.accent = '#123456';
    if (!endpoint) {
      const created = (await post({template:saved}).expect(201)).body.kit;
      endpoint = api+'/kits/'+created.id;
    } else {
      await request(app).patch(endpoint).set(auth).send({...fields,template:saved}).expect(200);
    }
    assert.deepEqual((await request(app).get(endpoint).set(auth).expect(200)).body.kit.template,saved);
  }
  for (const invalid of [
    {templateId:'unknown'}, {extra:true}, {content:{...saved.content,caption:'unsupported'}},
    {content:{...saved.content,headline:'a'.repeat(101)}}, {colors:{...saved.colors,text:'red'}},
    {typography:{...saved.typography,headlineFont:'unknown'}}, {typography:{...saved.typography,headlineWeight:900}},
    {visibility:{...saved.visibility,headline:1}}, {splitRatio:73},
  ]) {
    await request(app).patch(endpoint).set(auth).send({...fields,template:{...saved,...invalid}}).expect(400);
  }
  await request(app).patch(endpoint).set(foreign).send({...fields,template:saved}).expect(404);
  await request(app).get(endpoint).set(foreign).expect(404);
  assert.deepEqual((await request(app).get(api+'/kits').set(foreign)).body.kits,[]);
  await request(app).patch(endpoint).set(auth).send(fields).expect(200);
  const kits = (await request(app).get(api+'/kits').set(auth).expect(200)).body.kits;
  assert.deepEqual(kits.find(kit => endpoint.endsWith(kit.id)).template,saved);
});

test('upgraded multi-aspect thumbnail styles render all 8 styles across 9:16, 16:9, 1:1 with validation and watermark', async () => {
  const { THUMBNAIL_STYLES, THUMBNAIL_ASPECT_RATIOS, createThumbnailState } = await import('../../shared/thumbnailTemplates.mjs');
  const { writeFile } = await import('node:fs/promises');
  const verifyDir = process.env.CLIPFORGE_VERIFY_DIR;
  if (verifyDir) await mkdir(verifyDir, { recursive: true });

  const tplList = (await request(app).get(api + '/templates').set(auth).expect(200)).body;
  assert.equal(tplList.aspectRatios.length, 3);
  assert.equal(tplList.styles.length, 8);

  const kitRes = await request(app).post(api + '/kits').set(auth).send({
    ...fields,
    name: 'Thumb Kit',
    colors: ['#D8A657', '#39FF88'],
  }).expect(201);
  const kitId = kitRes.body.kit.id;
  await request(app).put(api + '/kits/' + kitId + '/logo').set(auth).attach('logo', png(), 'logo.png').expect(200);

  // Invalid upgrade inputs -> 400; cross-account -> 404
  await request(app).post(api + '/thumbnail').set(auth).send({
    videoId: video.id, seconds: 1, template: 'cinematic', title: 'Bad ratio', aspectRatio: '4:5',
  }).expect(400);
  await request(app).post(api + '/thumbnail').set(auth).send({
    videoId: video.id, seconds: 1, template: 'cinematic', title: 'Bad weight', headlineFont: 'Anton', headlineWeight: 700,
  }).expect(400);
  await request(app).post(api + '/thumbnail').set(auth).send({
    videoId: video.id, kitId, seconds: 1, template: 'cinematic', title: 'Bad crop', cropX: 120,
  }).expect(400);
  await request(app).post(api + '/thumbnail').set(foreign).send({
    videoId: video.id, seconds: 1, template: 'cinematic', aspectRatio: '9:16', title: 'Foreign',
  }).expect(404);

  // Verify ALL 8 styles across ALL 3 aspect ratios (24 combinations) + cropX framing shift & watermark ROI
  const cropSrc = path.join(mediaRoot, randomUUID() + '.mp4');
  let cropVideo;
  try {
    ffmpeg([
      '-f', 'lavfi', '-i',
      'color=red:s=1280x720:d=2,drawbox=x=640:y=0:w=640:h=720:color=lime@1:t=fill',
      '-c:v', 'libx264', cropSrc,
    ]);
    cropVideo = await Video.create({ userId: owner.id, title: 'Crop test', sourceType: 'upload', filePath: cropSrc });

    for (const style of THUMBNAIL_STYLES) {
      for (const ratio of THUMBNAIL_ASPECT_RATIOS) {
        const useWm = ratio.id === '9:16';
        const payload = {
          ...createThumbnailState(style, ratio.id),
          videoId: video.id,
          kitId,
          seconds: 0.8,
          title: style.id === 'cinematic' ? 'TEST %{pts} : \\ {drawtext}' : `${style.name.toUpperCase()} DROP`,
          subtitle: `${style.name} · LIVE`,
          cropX: ratio.id === '1:1' ? 80 : 20,
          cropY: 40,
          useWatermark: useWm,
        };
        const { body } = await request(app).post(api + '/thumbnail').set(auth).send(payload).expect('Content-Type', /image\/png/).expect(200);
        assert.deepEqual(pngDimensions(body), { width: ratio.width, height: ratio.height }, `${style.id} ${ratio.id}`);

        const rgb = ffmpeg(['-f', 'png_pipe', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], body);
        const px = (x, y) => {
          const i = (y * ratio.width + x) * 3;
          return [rgb[i], rgb[i + 1], rgb[i + 2]];
        };
        if (style.id === 'minimal') {
          const corner = px(8, 8);
          assert.ok(corner[0] > 220 && corner[1] > 220 && corner[2] > 210, `minimal light mat at ${ratio.id}: ${corner}`);
        } else if (style.id === 'luxury-editorial') {
          const mat = px(8, 8);
          assert.ok(mat[0] < 40 && mat[1] < 40 && mat[2] < 40, `luxury dark mat at ${ratio.id}: ${mat}`);
        } else if (style.id === 'retro') {
          const mat = px(8, 8);
          assert.ok(mat[0] > 220 && mat[1] > 210 && mat[2] > 190, `retro cream mat at ${ratio.id}: ${mat}`);
        } else if (style.id === 'versus') {
          const leftBand = px(10, Math.round(ratio.height * 0.4));
          const rightBand = px(ratio.width - 10, Math.round(ratio.height * 0.4));
          assert.ok(leftBand.some((v, idx) => Math.abs(v - rightBand[idx]) >= 40), `versus distinct side bands at ${ratio.id}`);
        }
        if (verifyDir && ratio.id === '9:16' && ['cinematic', 'retro'].includes(style.id)) {
          await writeFile(path.join(verifyDir, `thumb_${style.id}_${ratio.id.replace(':', 'x')}.png`), body);
        }
      }
    }

    // Verify cropX actually shifts horizontal framing on a wide source + watermark ROI toggle
    const reqCrop = (cropX, useWatermark) => request(app).post(api + '/thumbnail').set(auth).send({
      ...createThumbnailState('cinematic', '9:16'),
      videoId: cropVideo.id, kitId, seconds: 0.5, title: 'CROP CHECK', subtitle: '', cropX, cropY: 50, useWatermark,
    }).expect(200);
    const leftImg = await reqCrop(5, false);
    const rightImg = await reqCrop(95, false);
    const rightWmImg = await reqCrop(95, true);
    const decode = buf => ffmpeg(['-f', 'png_pipe', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], buf.body);
    const leftRgb = decode(leftImg), rightRgb = decode(rightImg), rightWmRgb = decode(rightWmImg);
    const upperPx = buf => [...buf.subarray((350 * 1080 + 540) * 3, (350 * 1080 + 540) * 3 + 3)];
    assert.ok(upperPx(leftRgb)[0] > 170 && upperPx(leftRgb)[1] < 60, `cropX=5 samples left red half: ${upperPx(leftRgb)}`);
    assert.ok(upperPx(rightRgb)[1] > 170 && upperPx(rightRgb)[0] < 60, `cropX=95 samples right green half: ${upperPx(rightRgb)}`);
    // Watermark (red kit logo at top-right) turns top-right corner red over green background only when enabled
    const tr = (buf) => [...buf.subarray((60 * 1080 + 990) * 3, (60 * 1080 + 990) * 3 + 3)];
    assert.ok(tr(rightWmRgb)[0] >= 110 && tr(rightWmRgb)[0] > tr(rightRgb)[0] + 90 && tr(rightWmRgb)[1] < tr(rightRgb)[1],
      `watermark top-right ROI missing when enabled: ${tr(rightWmRgb)} vs ${tr(rightRgb)}`);
    assert.ok(tr(rightRgb)[1] > 100 && tr(rightRgb)[0] < 30, `watermark top-right ROI leaked when disabled: ${tr(rightRgb)}`);
  } finally {
    if (cropVideo) await Video.deleteOne({ _id: cropVideo._id });
    await unlink(cropSrc).catch(() => {});
  }
});

test('all 15 brand templates render valid 1080x1920 H264/AAC MP4s with customizations, watermark and escaping', async () => {
  const { BRAND_TEMPLATES, createTemplateState } = await import('../../shared/brandTemplates.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  // normalizeLogo returns a Buffer directly
  const cleanPng = await normalizeLogo(png());
  const verifyDir = process.env.CLIPFORGE_VERIFY_DIR;
  if (verifyDir) await mkdir(verifyDir, { recursive: true });

  const workDir = await mkdtemp(path.join(tmpdir(), 'clipforge-brand15-'));
  const uploadsDir = path.join(workDir, 'uploads');
  const rendersDir = path.join(workDir, 'renders');
  await mkdir(uploadsDir);
  await mkdir(rendersDir);
  const srcId = randomUUID();
  const srcPath = path.join(uploadsDir, `${srcId}.mp4`);
  const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { windowsHide: true }).toString('utf8'));

  try {
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', srcPath,
    ]);
    const vid = { _id: 'a'.repeat(24), userId: 'b'.repeat(24), filePath: srcPath };
    const wm = { kitId: 'c'.repeat(24), pos: 'bottom-right', opacity: 0.75, scale: 0.14, png: cleanPng };

    for (let idx = 0; idx < BRAND_TEMPLATES.length; idx++) {
      const preset = BRAND_TEMPLATES[idx];
      const tpl = createTemplateState(preset);
      tpl.content[preset.supportedFields[0]] = idx === 0 ? 'CLIP %{pts} : \\ {drawtext}' : `${preset.name} Title`;
      if (preset.supportedFields.includes('subtitle')) tpl.content.subtitle = 'Episode 04';
      tpl.colors.accent = '#E08E45';
      tpl.typography.outline = idx % 2 === 0;
      tpl.typography.shadow = true;
      if (tpl.splitRatio != null) tpl.splitRatio = 60;

      const shortId = idx.toString(16).padStart(24, 'c');
      const token = randomUUID();
      const outDir = path.join(rendersDir, String(vid.userId), shortId);
      await mkdir(outDir, { recursive: true });
      const outPath = path.join(outDir, `${token}.mp4`);

      const edl = shortEdl({ videoId: vid._id, momentId: shortId, start: 0, end: 3, layout: 'gameplay_full' }, 3);
      await renderMedia(vid, edl, outPath, undefined, {
        sourceRoot: uploadsDir,
        watermark: idx % 3 === 0 ? wm : undefined,
        brandSnapshot: { kitName: 'Creator', colors: ['#E08E45', '#1F242D'], template: tpl },
      });
      const probed = probe(outPath);
      verifyOutput(probed, 3, [1080, 1920], 30);

      // Decoded pixel checks proving EVERY one of all 15 layouts renders distinctly (no fallback collapse) + watermarks
      const rgb = ffmpeg(['-ss', '1.2', '-i', outPath, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
      const px = (x, y) => [...rgb.subarray((y * 1080 + x) * 3, (y * 1080 + x) * 3 + 3)];
      switch (preset.id) {
        case 'editorial':
          assert.ok(px(20, 20).every(c => c < 45) && px(200, 1850).every(c => c < 45), `editorial dark mat: ${px(20, 20)}`);
          assert.ok(px(300, 900).some(c => c > 120), `editorial inset media missing: ${px(300, 900)}`);
          break;
        case 'social-frame':
          assert.ok(px(20, 20).every(c => c > 210), `social-frame light canvas: ${px(20, 20)}`);
          break;
        case 'cinematic':
          assert.ok(px(540, 150).every(c => c < 30), `cinematic top letterbox: ${px(540, 150)}`);
          assert.ok(px(15, 900).some(c => c > 70), `cinematic full-width band: ${px(15, 900)}`);
          break;
        case 'swiss-minimal':
          assert.ok(px(20, 20).every(c => c > 215), `swiss-minimal cream mat: ${px(20, 20)}`);
          assert.ok(px(200, 900).some(c => c > 120), `swiss-minimal center media: ${px(200, 900)}`);
          break;
        case 'glass-creator': {
          const topFull = px(960, 120);
          const dockCorner = px(100, 1720);
          assert.ok(topFull.some(c => c > 60), `glass-creator full-bleed top-right media: ${topFull}`);
          assert.ok(dockCorner.every(c => c < 200), `glass-creator frosted bottom dock: ${dockCorner}`);
          break;
        }
        case 'bold-statement': {
          const bar = px(200, 1680);
          assert.ok(bar[0] > 180 && bar[1] > 100 && bar[2] < 120 && bar[0] > bar[2] + 60, `bold-statement amber bottom strip: ${bar}`);
          break;
        }
        case 'modern-collage': {
          const mat = px(20, 20);
          assert.ok(mat[0] > 200 && mat[1] > 195 && mat[2] > 180, `modern-collage light canvas: ${mat}`);
          const plate = px(100, 320);
          assert.ok(plate[0] > 170 && plate[1] > 95 && plate[2] < 120 && plate[0] > plate[2] + 60, `modern-collage accent plate: ${plate}`);
          break;
        }
        case 'luxury-editorial': {
          const mat = px(20, 20);
          const border = px(55, 960);
          assert.ok(mat.every(c => c < 40), `luxury-editorial dark mat: ${mat}`);
          assert.ok(border[0] > 140 && border[1] > 80 && border[0] > border[2] + 40, `luxury-editorial accent frame border: ${border}`);
          break;
        }
        case 'creator-post':
          assert.ok(px(540, 1550).every(c => c < 50), `creator-post dark lower body below media: ${px(540, 1550)}`);
          break;
        case 'kinetic-type': {
          const leftBand = px(120, 960);
          const rightSide = px(900, 960);
          assert.ok(leftBand.some((c, i) => Math.abs(c - rightSide[i]) >= 40), `kinetic-type split palette: ${leftBand} vs ${rightSide}`);
          let accentPixels = 0;
          for (let y = 780; y < 1200; y += 10) {
            const p = px(160, y);
            if (p[0] > 175 && p[1] > 100 && p[2] < 120 && p[0] > p[2] + 60) accentPixels++;
          }
          assert.ok(accentPixels >= 3, 'kinetic-type accent subtitle bar missing');
          break;
        }
        case 'retro-modern': {
          const mat = px(20, 20);
          const stamp = px(640, 1612);
          assert.ok(mat[0] > 200 && mat[1] > 190 && mat[2] > 170, `retro-modern warm mat: ${mat}`);
          assert.ok(stamp[0] > 170 && stamp[1] > 95 && stamp[0] > stamp[2] + 60, `retro-modern bottom-right accent stamp: ${stamp}`);
          break;
        }
        case 'spotlight':
          assert.ok(px(500, 250).some(c => c > 90), `spotlight full-bleed top media: ${px(500, 250)}`);
          break;
        case 'split-canvas': {
          const bottomPanel = px(80, 1750);
          assert.ok(bottomPanel[0] > 210 && bottomPanel[1] > 210 && bottomPanel[2] > 200, `split-canvas cream bottom panel: ${bottomPanel}`);
          assert.ok(px(40, 40).some(c => c > 90), `split-canvas top media: ${px(40, 40)}`);
          break;
        }
        case 'studio-frame': {
          const pill = px(635, 122);
          assert.ok(px(20, 20).every(c => c < 45), `studio-frame dark canvas: ${px(20, 20)}`);
          assert.ok(pill[0] > 170 && pill[1] > 100 && pill[2] < 120 && pill[0] > pill[2] + 60, `studio-frame top-right accent pill: ${pill}`);
          break;
        }
        case 'signature': {
          const topDimmed = px(20, 20);
          assert.ok(topDimmed[0] > 140 && topDimmed[1] > 140 && topDimmed[2] < 110 && topDimmed[0] > topDimmed[2] + 60, `signature dimmed full-bleed top stripe: ${topDimmed}`);
          break;
        }
        default:
          assert.fail(`Missing pixel verification branch for ${preset.id}`);
      }
      // Corner watermark (red normalized PNG) present ONLY when idx % 3 === 0
      const wmPx = px(980, 1820);
      if (idx % 3 === 0) assert.ok(wmPx[0] > 120 && wmPx[1] < 80, `${preset.id} bottom-right watermark missing: ${wmPx}`);
      else assert.ok(!(wmPx[0] > 150 && wmPx[1] < 40 && wmPx[2] < 40), `${preset.id} leaked watermark when disabled: ${wmPx}`);
    }

    // Exercise real BrandKit API validation + persistence contract for letterSpacing ([-0.05, 0.2]) & ASS override safety
    const { brandSnapshotForKit } = await import('../src/modules/brand/brand.service.js');
    const editorialPreset = BRAND_TEMPLATES[0];
    const invalidKitTpl = createTemplateState(editorialPreset);
    invalidKitTpl.typography.letterSpacing = 0.25;
    await request(app).post(api + '/kits').set(auth).send({ ...fields, name: 'Invalid LS', template: invalidKitTpl }).expect(400);

    const persistAndRender = async (mutate) => {
      const tpl = createTemplateState(editorialPreset);
      tpl.content.headline = 'WIDE';
      tpl.visibility.badge = false;
      tpl.visibility.category = false;
      tpl.visibility.subtitle = false;
      tpl.visibility.creatorName = false;
      tpl.visibility.accentRule = false;
      mutate(tpl);
      const { body: { kit: savedKit } } = await request(app).post(api + '/kits').set(auth)
        .send({ ...fields, name: 'Persisted LS ' + tpl.typography.letterSpacing, template: tpl }).expect(201);
      const fetched = (await request(app).get(api + '/kits/' + savedKit.id).set(auth).expect(200)).body.kit;
      assert.equal(fetched.template.typography.letterSpacing, tpl.typography.letterSpacing);
      const { brandSnapshot } = await brandSnapshotForKit(owner.id, savedKit.id, { requireTemplate: true });

      const shortId = randomUUID().replaceAll('-', '').slice(0, 24);
      const outDir = path.join(rendersDir, String(vid.userId), shortId);
      await mkdir(outDir, { recursive: true });
      const outPath = path.join(outDir, `${randomUUID()}.mp4`);
      const edl = shortEdl({ videoId: vid._id, momentId: shortId, start: 0, end: 1, layout: 'gameplay_full' }, 3);
      await renderMedia(vid, edl, outPath, undefined, {
        sourceRoot: uploadsDir,
        brandSnapshot,
      });
      return ffmpeg(['-ss', '0.4', '-i', outPath, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
    };

    const [tightRgb, wideRgb, hiddenRgb, injectedRgb] = await Promise.all([
      persistAndRender(t => { t.typography.letterSpacing = 0; }),
      persistAndRender(t => { t.typography.letterSpacing = 0.2; }),
      persistAndRender(t => { t.visibility.headline = false; }),
      persistAndRender(t => {
        t.typography.letterSpacing = 0.15;
        t.content.headline = '{\\fs220}A';
      }),
    ]);

    const headlineStats = (buf) => {
      let minX = 1080, maxX = 0, minY = 1920, maxY = 0, bright = 0;
      for (let y = 120; y < 480; y++) {
        for (let x = 40; x < 1040; x++) {
          const i = (y * 1080 + x) * 3;
          if (buf[i] > 190 && buf[i + 1] > 190 && buf[i + 2] > 180) {
            bright++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      return { bright, span: bright ? maxX - minX : 0, height: bright ? maxY - minY : 0 };
    };
    const tightStats = headlineStats(tightRgb);
    const wideStats = headlineStats(wideRgb);
    const hiddenStats = headlineStats(hiddenRgb);
    const injectedStats = headlineStats(injectedRgb);
    assert.ok(tightStats.bright > 500, `tight headline should render pixels: ${JSON.stringify(tightStats)}`);
    assert.ok(wideStats.span > tightStats.span + 25, `persisted letterSpacing=0.2 should widen headline span: ${JSON.stringify({ tightStats, wideStats })}`);
    assert.ok(hiddenStats.bright < 50, `hidden headline should not draw headline pixels: ${JSON.stringify(hiddenStats)}`);
    assert.ok(injectedStats.bright > tightStats.bright && injectedStats.height <= tightStats.height + 35,
      `ASS override tag must render literally at normal single-line height: ${JSON.stringify({ tightStats, injectedStats })}`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('brand render queue routes enforce ownership, support short <15s videos, snapshot immutably and stay hidden from /api/shorts', async () => {
  const { createTemplateState, BRAND_TEMPLATES } = await import('../../shared/brandTemplates.mjs');
  // Use first two real template IDs
  const [tpl1, tpl2] = BRAND_TEMPLATES;
  const template = createTemplateState(tpl1);
  template.content[tpl1.supportedFields[0]] = 'SNAPSHOTTED TITLE';
  template.colors.accent = '#44AA88';

  const { body: { kit } } = await request(app).post(api + '/kits').set(auth).send({ ...fields, template }).expect(201);
  await request(app).put(api + '/kits/' + kit.id + '/logo').set(auth).attach('logo', png(), 'logo.png').expect(200);

  // Create two brand renders for the same user (tests partial index with missing momentId and <15s source)
  const r1 = (await request(app).post(api + '/renders').set(auth).send({ videoId: video.id, kitId: kit.id }).expect(202)).body.render;
  const r2 = (await request(app).post(api + '/renders').set(auth).send({ videoId: video.id, kitId: kit.id }).expect(202)).body.render;
  assert.equal(r1.status, 'approved');
  assert.notEqual(r1.id, r2.id);

  // Mutate and delete the BrandKit AFTER render acceptance; r1 must retain its snapshotted template!
  const mutated = createTemplateState(tpl2);
  await request(app).patch(api + '/kits/' + kit.id).set(auth).send({ ...fields, template: mutated }).expect(200);
  await request(app).delete(api + '/kits/' + kit.id).set(auth).expect(204);

  const list = (await request(app).get(api + '/renders?videoId=' + video.id).set(auth).expect(200)).body.renders;
  assert.equal(list.length, 2);

  // Auth isolation & /api/shorts exclusion
  await request(app).get(api + '/renders/' + r1.id).set(foreign).expect(404);
  await request(app).post(api + '/renders/' + r1.id + '/retry').set(foreign).expect(404);
  await request(app).get(api + '/renders/' + r1.id + '/file').set(foreign).expect(404);
  assert.deepEqual((await request(app).get('/api/shorts').set(auth).expect(200)).body.shorts, []);

  // Worker processes r1 with snapshotted template
  const job = { data: { shortId: r1.id, userId: owner.id, delivery: r1.delivery, attempt: r1.attempt } };
  await processRender(job);
  const done = (await request(app).get(api + '/renders/' + r1.id).set(auth).expect(200)).body.render;
  assert.equal(done.status, 'ready');
  assert.equal(done.templateId, tpl1.id);

  await request(app).post(api + '/renders/' + r1.id + '/retry').set(auth).expect(409);
  const dl = await request(app).get(api + '/renders/' + r1.id + '/file?download=1').set(auth).expect(200);
  assert.match(dl.headers['content-type'], /video\/mp4/);
  assert.ok(dl.body.length > 1000);

  // Verify audio-free (no audio stream) <3s video also renders cleanly via synthetic silent AAC fallback
  const silentSrc = path.join(mediaRoot, randomUUID() + '.mp4');
  try {
    ffmpeg(['-f', 'lavfi', '-i', 'color=black:s=160x90:d=2', '-c:v', 'libx264', silentSrc]);
    const silentVid = await Video.create({ userId: owner.id, title: 'Silent short', sourceType: 'upload', filePath: silentSrc });
    const silentKit = (await request(app).post(api + '/kits').set(auth).send({ ...fields, template }).expect(201)).body.kit;
    const sr = (await request(app).post(api + '/renders').set(auth).send({ videoId: silentVid.id, kitId: silentKit.id }).expect(202)).body.render;
    await processRender({ data: { shortId: sr.id, userId: owner.id, delivery: sr.delivery, attempt: sr.attempt } });
    const srDone = (await request(app).get(api + '/renders/' + sr.id).set(auth).expect(200)).body.render;
    assert.equal(srDone.status, 'ready');
  } finally {
    await unlink(silentSrc).catch(() => {});
  }
});

test('brand-render admission coordinates with VideoLease during deletion and cleans up failed admissions', async (t) => {
  const { createTemplateState, BRAND_TEMPLATES } = await import('../../shared/brandTemplates.mjs');
  const template = createTemplateState(BRAND_TEMPLATES[0]);
  const { body: { kit } } = await request(app).post(api + '/kits').set(auth).send({ ...fields, template }).expect(201);

  const raceSrc = path.join(mediaRoot, randomUUID() + '.mp4');
  ffmpeg(['-f', 'lavfi', '-i', 'color=blue:s=160x90:d=2', '-c:v', 'libx264', raceSrc]);
  const raceVideo = await Video.create({ userId: owner.id, title: 'Race video', sourceType: 'upload', filePath: raceSrc });

  try {
    // 1) Delete-first ordering: active delete lease blocks brand-render admission without creating a Short
    const delLease = await claimVideoLease(owner.id, raceVideo.id, 'delete');
    try {
      await request(app).post(api + '/renders').set(auth).send({ videoId: raceVideo.id, kitId: kit.id }).expect(409);
      assert.equal(await Short.countDocuments({ userId: owner.id, videoId: raceVideo._id }), 0);
    } finally {
      await releaseVideoLease(delLease);
    }

    // 2) Admission failure (missing kit) releases the render lease so deletion can proceed immediately
    await request(app).post(api + '/renders').set(auth).send({ videoId: raceVideo.id, kitId: 'f'.repeat(24) }).expect(404);
    assert.equal(await VideoLease.exists({ userId: owner.id, videoId: raceVideo._id }), null);

    // 3) Render-first ordering: paused admission holding render lease blocks deleteVideoForUser with 409 DELETE_IN_PROGRESS
    const entered = Promise.withResolvers();
    const releasePause = Promise.withResolvers();
    const origFind = BrandKit.findOne.bind(BrandKit);
    const mock = t.mock.method(BrandKit, 'findOne', (...args) => {
      const q = origFind(...args);
      const origSelect = q.select.bind(q);
      q.select = (...sel) => ({
        then: (resolve, reject) => {
          entered.resolve();
          return releasePause.promise.then(() => origSelect(...sel)).then(resolve, reject);
        },
      });
      return q;
    });

    const renderReq = Promise.resolve().then(() =>
      request(app).post(api + '/renders').set(auth).send({ videoId: raceVideo.id, kitId: kit.id }).expect(202));
    await entered.promise;
    try {
      await assert.rejects(deleteVideoForUser(owner.id, raceVideo.id), e => e.status === 409 && e.code === 'DELETE_IN_PROGRESS');
      assert.ok(await Video.exists({ _id: raceVideo._id, userId: owner.id }), 'video preserved while render admission holds lease');
    } finally {
      mock.mock.restore();
      releasePause.resolve();
    }
    const created = await renderReq;
    assert.equal(created.body.render.status, 'approved');
    assert.equal(await VideoLease.exists({ userId: owner.id, videoId: raceVideo._id }), null);

    // The accepted queued render still requires its source after admission releases the lease.
    await assert.rejects(deleteVideoForUser(owner.id, raceVideo.id), e => e.status === 409 && e.code === 'VIDEO_IN_USE');
    // Simulate a terminal rejection of this disposable queued render before deletion.
    await Short.updateOne({ _id: created.body.render.id, userId: owner.id, status: 'approved' }, { $set: { status: 'rejected' } });
    await deleteVideoForUser(owner.id, raceVideo.id);
    assert.equal(await Video.exists({ _id: raceVideo._id }), null);
    await request(app).post(api + '/renders').set(auth).send({ videoId: raceVideo.id, kitId: kit.id }).expect(404);
  } finally {
    await VideoLease.deleteMany({ userId: owner.id, videoId: raceVideo._id }).catch(() => {});
    await unlink(raceSrc).catch(() => {});
  }
});

test('VideoLease enforces expiry rejection, paused-worker & ready fencing, DB error conservatism, and safe cleanup', async (t) => {
  const { createTemplateState, BRAND_TEMPLATES } = await import('../../shared/brandTemplates.mjs');
  const { writeFile, access, mkdir: mkdirFs, rm: rmFs } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { attemptPath } = await import('../src/modules/shorts/shorts.media.js');

  const tpl = createTemplateState(BRAND_TEMPLATES[0]);
  const { body: { kit } } = await request(app).post(api + '/kits').set(auth).send({ ...fields, template: tpl }).expect(201);

  const fSrc = path.join(mediaRoot, randomUUID() + '.mp4');
  ffmpeg(['-f', 'lavfi', '-i', 'color=blue:s=160x90:d=2', '-f', 'lavfi', '-i', 'aevalsrc=0.1*sin(2*PI*440*t):c=stereo:s=48000:d=2', '-c:v', 'libx264', '-c:a', 'aac', fSrc]);
  const fVid = await Video.create({ userId: owner.id, title: 'Fencing vid', sourceType: 'upload', filePath: fSrc });
  const localPaths = { root: path.join(tmpdir(), 'clipforge-lease-fence-' + randomUUID()) };
  await mkdirFs(localPaths.root, { recursive: true });

  const makeApprovedRender = async () => {
    const res = await request(app).post(api + '/renders').set(auth).send({ videoId: fVid.id, kitId: kit.id }).expect(202);
    return res.body.render;
  };

  try {
    // 1. Expired lease renewal rejection & wrong token/kind/owner rejection
    const expLease = await claimVideoLease(owner.id, fVid.id, 'render');
    const past = new Date(Date.now() - 5000);
    await VideoLease.updateOne({ _id: expLease._id }, { $set: { leaseUntil: past } });
    await assert.rejects(renewVideoLease(expLease), e => e.status === 409 && e.code === 'NEEDS_RECOVERY');
    assert.equal((await VideoLease.findById(expLease._id)).leaseUntil.getTime(), past.getTime());
    await recoverStaleVideoLease({ userId: owner.id, videoId: fVid.id, expectedToken: expLease.token, confirmExecutorsStopped: true });
    assert.equal(await VideoLease.exists({ userId: owner.id, videoId: fVid.id }), null);

    // 2. Lease loss DURING rendering retires attempt cleanly and never becomes ready
    const rLoss = await makeApprovedRender();
    await assert.rejects(
      processRender(
        { data: { shortId: rLoss.id, userId: owner.id, delivery: rLoss.delivery, attempt: rLoss.attempt } },
        {
          paths: localPaths,
          render: async (_v, _edl, dest) => {
            await writeFile(dest, 'partial-bytes');
            const cur = await VideoLease.findOne({ userId: owner.id, videoId: fVid.id }).lean();
            await VideoLease.updateOne({ _id: cur._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
            await recoverStaleVideoLease({ userId: owner.id, videoId: fVid.id, expectedToken: cur.token, confirmExecutorsStopped: true });
          },
        },
      ),
      /recovery|ownership|progress/i,
    );
    assert.notEqual((await Short.findById(rLoss.id)).status, 'ready');

    // 3. Paused worker resuming AFTER expiry + replacement by delete OR successor attempt (safe cleanup preserves successor)
    const rPaused = await makeApprovedRender();
    const pausedInRender = Promise.withResolvers();
    const resumePaused = Promise.withResolvers();
    let staleAttemptFile;
    const workerRun = processRender(
      { data: { shortId: rPaused.id, userId: owner.id, delivery: rPaused.delivery, attempt: rPaused.attempt } },
      {
        paths: localPaths,
        render: async (_v, _edl, dest) => {
          staleAttemptFile = dest;
          await writeFile(dest, 'stale-output');
          pausedInRender.resolve();
          await resumePaused.promise;
        },
      },
    );
    await pausedInRender.promise;
    const heldLease = await VideoLease.findOne({ userId: owner.id, videoId: fVid.id }).lean();
    assert.ok(heldLease?.token);
    await VideoLease.updateOne({ _id: heldLease._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
    // Recover stale lease (retires attempt 1 & clears renderLeaseToken) -> start successor attempt 2!
    await recoverStaleVideoLease({ userId: owner.id, videoId: fVid.id, expectedToken: heldLease.token, confirmExecutorsStopped: true });
    const afterRecovery = await Short.findById(rPaused.id).lean();
    assert.equal(afterRecovery.status, 'approved');
    assert.equal(afterRecovery.attempt, 2);
    assert.equal(afterRecovery.renderLeaseToken, undefined);

    // Run successor attempt 2 completely to ready BEFORE unpausing stale worker 1!
    let successorFile;
    await processRender(
      { data: { shortId: rPaused.id, userId: owner.id, delivery: rPaused.delivery, attempt: 2 } },
      {
        paths: localPaths,
        render: async (_v, _edl, dest) => {
          successorFile = dest;
          await writeFile(dest, 'valid-successor-mp4');
        },
      },
    );
    assert.equal((await Short.findById(rPaused.id)).status, 'ready');
    assert.equal(await VideoLease.exists({ userId: owner.id, videoId: fVid.id }), null);

    // Claim delete lease on fVid, then wake stale worker 1: must fail AND preserve successor output & delete lease!
    const repDelLease = await claimVideoLease(owner.id, fVid.id, 'delete');
    try {
      resumePaused.resolve();
      await assert.rejects(workerRun);
      assert.equal((await Short.findById(rPaused.id)).status, 'ready');
      assert.equal((await Short.findById(rPaused.id)).renderPath, successorFile);
      await access(successorFile);
      await assert.rejects(access(staleAttemptFile), { code: 'ENOENT' });
      assert.ok(await VideoLease.findOne({ _id: repDelLease._id, kind: 'delete', token: repDelLease.token }));
    } finally {
      await releaseVideoLease(repDelLease);
    }

    // 4. Lease loss IMMEDIATELY before ready publication (post-verify -> pre-update CAS fence)
    const rPreReady = await makeApprovedRender();
    let capturedToken;
    const origShortUpdate = Short.updateOne.bind(Short);
    const shortMock = t.mock.method(Short, 'updateOne', async (filter, update, opts) => {
      if (filter?.status === 'rendering' && filter?.renderLeaseToken && update?.$set?.status === 'ready') {
        capturedToken = filter.renderLeaseToken;
        // Simulate recovery clearing renderLeaseToken right between verifyLease() and Short.updateOne(ready)
        await origShortUpdate({ _id: rPreReady.id }, { $set: { status: 'approved', attempt: 2 }, $unset: { attemptToken: 1, renderLeaseToken: 1 } });
      }
      return origShortUpdate(filter, update, opts);
    });
    try {
      await assert.rejects(
        processRender(
          { data: { shortId: rPreReady.id, userId: owner.id, delivery: rPreReady.delivery, attempt: rPreReady.attempt } },
          { paths: localPaths, render: async (_v, _edl, dest) => { await writeFile(dest, 'bytes'); } },
        ),
        /ownership changed/i,
      );
      assert.ok(capturedToken);
      assert.notEqual((await Short.findById(rPreReady.id)).status, 'ready');
    } finally {
      shortMock.mock.restore();
    }

    // 5. DB error during final ownership verification fails conservatively without setting ready
    const rDbErr = await makeApprovedRender();
    let updateCalls = 0;
    const origLeaseUpdate = VideoLease.updateOne.bind(VideoLease);
    const leaseMock = t.mock.method(VideoLease, 'updateOne', async (...args) => {
      updateCalls++;
      if (updateCalls === 2) throw new Error('Simulated DB outage on final lease renew');
      return origLeaseUpdate(...args);
    });
    try {
      await assert.rejects(
        processRender(
          { data: { shortId: rDbErr.id, userId: owner.id, delivery: rDbErr.delivery, attempt: rDbErr.attempt } },
          { paths: localPaths, render: async (_v, _edl, dest) => { await writeFile(dest, 'bytes'); } },
        ),
        /Simulated DB outage/,
      );
      const afterDbErr = await Short.findById(rDbErr.id).lean();
      assert.equal(afterDbErr.status, 'approved');
      assert.equal(afterDbErr.attempt, 2);
      assert.equal(await VideoLease.exists({ userId: owner.id, videoId: fVid.id }), null);
    } finally {
      leaseMock.mock.restore();
    }

    // 6. Successful normal rendering reaches ready and cleanly releases lease & writes expected path
    const rOk = await makeApprovedRender();
    await processRender(
      { data: { shortId: rOk.id, userId: owner.id, delivery: rOk.delivery, attempt: rOk.attempt } },
      { paths: localPaths, render: async (_v, _edl, dest) => { await writeFile(dest, 'clean-mp4'); } },
    );
    const readyRow = await Short.findById(rOk.id).lean();
    assert.equal(readyRow.status, 'ready');
    assert.equal(readyRow.renderLeaseToken, undefined);
    assert.equal(readyRow.renderPath, await attemptPath({ _id: rOk.id, userId: owner.id }, readyRow.attemptToken, localPaths));
    assert.equal(await VideoLease.exists({ userId: owner.id, videoId: fVid.id }), null);
  } finally {
    await VideoLease.deleteMany({ userId: owner.id, videoId: fVid._id }).catch(() => {});
    await rmFs(localPaths.root, { recursive: true, force: true }).catch(() => {});
    await unlink(fSrc).catch(() => {});
  }
});

test('render lease survives failed staged cleanup and guarded recovery removes only its admission', async t => {
  const { body: { kit } } = await request(app).post(api + '/kits').set(auth).send(fields).expect(201);
  const update = Short.findOneAndUpdate.bind(Short);
  const failAdmission = t.mock.method(Short, 'findOneAndUpdate', (filter, ...args) => {
    if (filter.status === 'admitting') throw new Error('admission interrupted');
    return update(filter, ...args);
  });
  const failCleanup = t.mock.method(Short, 'deleteMany', () => { throw new Error('cleanup unavailable'); });
  await request(app).post(api + '/renders').set(auth).send({ videoId: video.id, kitId: kit.id }).expect(500);
  failAdmission.mock.restore();
  failCleanup.mock.restore();
  const lease = await VideoLease.findOne({ userId: owner.id, videoId: video.id });
  assert.ok(lease);
  const bound = { userId: owner.id, videoId: video.id, admissionLeaseToken: lease.token, status: 'admitting' };
  assert.ok(await Short.exists(bound));
  await assert.rejects(releaseVideoLease(lease), { code: 'NEEDS_RECOVERY' });
  await VideoLease.updateOne({ _id: lease.id }, { $set: { leaseUntil: new Date(0) } });
  await recoverStaleVideoLease({ userId: owner.id, videoId: video.id, expectedToken: lease.token, confirmExecutorsStopped: true });
  assert.equal(await Short.exists(bound), null);
  assert.equal(await VideoLease.exists({ _id: lease.id }), null);
});

test('worker retirement precedes release and interrupted cleanup retains a recoverable lease', async t => {
  const { body: { kit } } = await request(app).post(api + '/kits').set(auth).send(fields).expect(201);
  for (const failAt of ['retirement', 'release']) {
    const { body: { render } } = await request(app).post(api + '/renders').set(auth)
      .send({ videoId: video.id, kitId: kit.id }).expect(202);
    const model = failAt === 'release' ? VideoLease : Short;
    const method = failAt === 'release' ? 'deleteOne' : 'updateOne';
    const original = model[method].bind(model);
    const injected = t.mock.method(model, method, (filter, ...args) => {
      if (filter.kind === 'render' || typeof filter.renderLeaseToken === 'string' && args[0]?.$inc?.attempt)
        throw new Error('interrupted ' + failAt);
      return original(filter, ...args);
    });
    await assert.rejects(processRender({ data: { userId: owner.id, shortId: render.id, delivery: 1, attempt: 1 } },
      { render: async () => { throw new Error('render failed'); } }), new RegExp('interrupted ' + failAt));
    injected.mock.restore();
    const lease = await VideoLease.findOne({ userId: owner.id, videoId: video.id });
    assert.ok(lease);
    const row = await Short.findById(render.id);
    assert.equal(row.status, failAt === 'release' ? 'approved' : 'rendering');
    assert.equal(row.renderLeaseToken, failAt === 'release' ? undefined : lease.token);
    await VideoLease.updateOne({ _id: lease.id }, { $set: { leaseUntil: new Date(0) } });
    await recoverStaleVideoLease({ userId: owner.id, videoId: video.id, expectedToken: lease.token, confirmExecutorsStopped: true });
    assert.equal((await Short.findById(render.id)).attempt, 2);
  }
});

test('brand renders expose truthful states and complete end-to-end via BullMQ worker + FFmpeg + file download', async () => {
  const { createTemplateState, BRAND_TEMPLATES } = await import('../../shared/brandTemplates.mjs');
  const { startRenderWorker } = await import('../src/jobs/renderWorker.js');
  const { openRenderQueue, renderJobId, renderWorkerHeartbeatKey } = await import('../src/jobs/renderQueue.js');

  const { connection: redisProbe, queue: qProbe, ready: probeReady, close: closeProbe } = openRenderQueue();
  await probeReady();
  assert.equal(await redisProbe.ping(), 'PONG');

  const tpl = createTemplateState(BRAND_TEMPLATES[0]);
  tpl.content.headline = 'LIVE PIPELINE';
  const { body: { kit } } = await request(app).post(api + '/kits').set(auth).send({
    ...fields,
    name: 'E2E Worker Kit',
    template: tpl,
  }).expect(201);

  const created = await request(app).post(api + '/renders').set(auth)
    .send({ videoId: video.id, kitId: kit.id }).expect(202);
  const render = created.body.render;
  assert.equal(render.status, 'approved');
  assert.equal(render.percentAvailable, false);
  assert.equal(render.percent, null);
  assert.equal(render.kitName, 'E2E Worker Kit');
  assert.equal(render.templateId, BRAND_TEMPLATES[0].id);
  assert.equal(render.videoTitle, video.title);

  // List across all videos (no videoId query param) restores owner renders and isolates foreign accounts
  const ownerList = (await request(app).get(api + '/renders').set(auth).expect(200)).body.renders;
  assert.ok(ownerList.some((r) => String(r.id) === String(render.id)));
  const foreignList = (await request(app).get(api + '/renders').set(foreign).expect(200)).body.renders;
  assert.equal(foreignList.length, 0);
  await request(app).get(api + '/renders/' + render.id).set(foreign).expect(404);

  // Non-render VideoLease surfaces waiting_resource truthfully
  const ingestLease = await claimVideoLease(owner.id, video.id, 'ingest');
  try {
    const waitingRes = (await request(app).get(api + '/renders/' + render.id).set(auth).expect(200)).body.render;
    assert.equal(waitingRes.stage, 'waiting_resource');
    assert.match(waitingRes.waitingReason, /ingest/i);
  } finally {
    await releaseVideoLease(ingestLease);
  }

  const existingHeartbeat = await redisProbe.get(renderWorkerHeartbeatKey());
  if (!existingHeartbeat) {
    const preWorker = (await request(app).get(api + '/renders/' + render.id).set(auth).expect(200)).body.render;
    assert.equal(preWorker.stage, 'waiting_worker');
    assert.equal(preWorker.workerOnline, false);
  }

  const closeWorker = await startRenderWorker();
  try {
    let finalRender = null;
    for (let i = 0; i < 60; i++) {
      const current = (await request(app).get(api + '/renders/' + render.id).set(auth).expect(200)).body.render;
      if (current.status === 'ready' || current.canRetry) {
        finalRender = current;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(finalRender, 'render did not reach terminal state within timeout');
    assert.equal(finalRender.status, 'ready');
    assert.equal(finalRender.stage, 'ready');
    assert.equal(finalRender.percent, 100);
    assert.equal(finalRender.percentAvailable, true);

    const fileRes = await request(app).get(api + '/renders/' + render.id + '/file?download=1').set(auth).expect(200);
    assert.match(fileRes.headers['content-type'], /video\/mp4/);
    assert.ok(fileRes.body.length > 1000, 'downloaded MP4 should contain video bytes');
    await request(app).get(api + '/renders/' + render.id + '/file').set(foreign).expect(404);
  } finally {
    await closeWorker();
    const job = await qProbe.getJob(renderJobId({ _id: render.id, delivery: render.delivery, attempt: render.attempt }));
    await job?.remove().catch(() => {});
    await closeProbe();
  }
});

test('branded rendering handles audio-longer-than-video mismatch (scorpio pattern), VFR fractional <15s, and preserves strict invalid-snapshot rejection', async () => {
  const { createTemplateState, BRAND_TEMPLATES } = await import('../../shared/brandTemplates.mjs');
  const { startRenderWorker } = await import('../src/jobs/renderWorker.js');
  const { openRenderQueue, renderJobId } = await import('../src/jobs/renderQueue.js');
  const { renderArguments, videoTimelineBounds } = await import('../src/modules/shorts/shorts.media.js');
  const { shortEdl } = await import('../src/modules/shorts/edl.js');

  const probe = (file) => JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { windowsHide: true }).toString('utf8'),
  );

  // Unit assertions for non-zero video start_time and missing stream duration fallback
  assert.deepEqual(
    videoTimelineBounds({
      format: { start_time: '0.000000', duration: '14.117007' },
      streams: [
        { codec_type: 'video', index: 0, start_time: '0.000000', duration: '14.100000' },
        { codec_type: 'audio', index: 1, start_time: '0.000000', duration: '14.117007' },
      ],
    }),
    { start: 0, end: 14.1, duration: 14.1, timeline: 14.117007, videoOffset: 0, videoDuration: 14.1 },
  );
  const offsetBounds = videoTimelineBounds({
    format: { start_time: '0.000000', duration: '6.250000' },
    streams: [{ codec_type: 'video', index: 0, start_time: '0.050000', duration: '6.100000' }],
  });
  assert.equal(offsetBounds.start, 0.05);
  assert.ok(Math.abs(offsetBounds.end - 6.15) < 1e-9);
  assert.ok(Math.abs(offsetBounds.duration - 6.1) < 1e-9);

  // Create real MP4 matching scorpio pattern: 60fps 4.100000s video + longer 4.350000s audio
  const mismatchSrc = path.join(mediaRoot, randomUUID() + '.mp4');
  // Create real VFR fractional <15s MP4 (non-uniform frame timestamps)
  const vfrSrc = path.join(mediaRoot, randomUUID() + '.mp4');

  const tpl = createTemplateState(BRAND_TEMPLATES[0]);
  tpl.content.headline = 'MISMATCH CHECK';
  const { body: { kit } } = await request(app).post(api + '/kits').set(auth).send({
    ...fields,
    name: 'JAAT-1 Test',
    template: tpl,
  }).expect(201);

  const { queue: qProbe, ready: probeReady, close: closeProbe } = openRenderQueue();
  await probeReady();

  let mismatchVideo;
  let vfrVideo;
  const createdRenderIds = [];
  let closeWorker;
  try {
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=60:duration=4.1',
      '-f', 'lavfi', '-i', 'aevalsrc=0.1*sin(2*PI*440*t):c=stereo:s=48000:d=4.35',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mismatchSrc,
    ]);
    const mismatchMeta = probe(mismatchSrc);
    const mismatchVideoStream = mismatchMeta.streams.find((s) => s.codec_type === 'video');
    assert.ok(
      Number(mismatchMeta.format.duration) > Number(mismatchVideoStream.duration),
      `fixture must reproduce format.duration (${mismatchMeta.format.duration}) > video.duration (${mismatchVideoStream.duration})`,
    );

    // Strict validation must STILL reject an immutable clip pointing to container format.duration
    const invalidSnapshotEdl = shortEdl(
      { videoId: 'a'.repeat(24), momentId: 'b'.repeat(24), start: 0, end: Number(mismatchMeta.format.duration), layout: 'gameplay_full' },
      Number(mismatchMeta.format.duration),
    );
    assert.throws(
      () => renderArguments(mismatchSrc, invalidSnapshotEdl, mismatchMeta, 'out.mp4'),
      /Clip clip range outside original video timeline/,
    );

    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=25:duration=3.2',
      '-f', 'lavfi', '-i', 'aevalsrc=0.1*sin(2*PI*330*t):c=stereo:s=48000:d=3.3',
      '-vf', 'setpts=if(lt(N\\,20)\\,PTS\\,PTS*1.25)',
      '-fps_mode', 'vfr',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', vfrSrc,
    ]);

    [mismatchVideo, vfrVideo] = await Video.create([
      {
        userId: owner.id,
        title: 'scorpio-mismatch',
        sourceType: 'upload',
        filePath: mismatchSrc,
        meta: { duration: Number(mismatchMeta.format.duration), fps: 60, width: 360, height: 640 },
      },
      {
        userId: owner.id,
        title: 'vfr-fractional',
        sourceType: 'upload',
        filePath: vfrSrc,
      },
    ]);

    closeWorker = await startRenderWorker();
    for (const [vid, expectedVideoStreamDur] of [
      [mismatchVideo, Number(mismatchVideoStream.duration)],
      [vfrVideo, null],
    ]) {
      const res = await request(app).post(api + '/renders').set(auth)
        .send({ videoId: vid.id, kitId: kit.id }).expect(202);
      const render = res.body.render;
      createdRenderIds.push(render);

      if (expectedVideoStreamDur !== null) {
        assert.equal(render.duration, expectedVideoStreamDur);
        const persisted = await Short.findById(render.id).lean();
        assert.equal(persisted.sourceStart, 0);
        assert.equal(persisted.sourceEnd, expectedVideoStreamDur);
      }

      let finalRender = null;
      for (let i = 0; i < 80; i++) {
        const cur = (await request(app).get(api + '/renders/' + render.id).set(auth).expect(200)).body.render;
        if (cur.status === 'ready' || cur.canRetry) {
          finalRender = cur;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.ok(finalRender, `render for ${vid.title} timed out`);
      assert.equal(finalRender.status, 'ready', finalRender.error || 'expected ready render');
      assert.equal(finalRender.error, null);

      const dl = await request(app).get(api + '/renders/' + render.id + '/file?download=1').set(auth).expect(200);
      assert.match(dl.headers['content-type'], /video\/mp4/);
      assert.ok(dl.body.length > 1000);
      const savedDoc = await Short.findById(render.id).lean();
      verifyOutput(probe(savedDoc.renderPath), savedDoc.duration, [1080, 1920], 30);
    }
  } finally {
    await closeWorker?.();
    for (const r of createdRenderIds) {
      const job = await qProbe.getJob(renderJobId({ _id: r.id, delivery: r.delivery, attempt: r.attempt }));
      await job?.remove().catch(() => {});
    }
    await closeProbe();
    if (mismatchVideo) await Video.deleteOne({ _id: mismatchVideo._id }).catch(() => {});
    if (vfrVideo) await Video.deleteOne({ _id: vfrVideo._id }).catch(() => {});
    await unlink(mismatchSrc).catch(() => {});
    await unlink(vfrSrc).catch(() => {});
  }
});

test('manual draft for a two-second owned video reopens, saves, previews and exports through the existing worker', async () => {
  const { copyFile, readFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update(await readFile(source)).digest('hex');
  const prefix = path.join(mediaRoot, video.id + '-' + hash.slice(0,16));
  const proxyPath = prefix + '-proxy.mp4', audioPath = prefix + '-audio.wav';
  await copyFile(source, proxyPath);
  try {
    ffmpeg(['-i',source,'-vn','-ar','16000','-ac','1','-c:a','pcm_s16le',audioPath]);
    await Video.updateOne({ _id:video.id, userId:owner.id }, { $set:{ proxyPath, audioPath,
      meta:{duration:2}, ingest:{source:{sha256:hash},proxyHash:hash,audioHash:hash,thumbnailHash:hash} } });
    const base = '/api/videos/'+video.id;
    const open = headers => request(app).post(base+'/manual-draft').set(headers).send({});
    await open(foreign).expect(404);
    const concurrent = await Promise.all([open(auth),open(auth)]);
    assert.ok(concurrent.every(r => [200,409].includes(r.status)));
    const row = concurrent.find(r => r.status === 200).body.short;
    assert.equal((await open(auth).expect(200)).body.short.editId,row.editId);
    assert.equal(await Short.countDocuments({userId:owner.id,videoId:video.id,renderKind:'manual'}),1);
    const endpoint = '/api/edits/'+row.editId;
    const {edl} = (await request(app).get(endpoint).set(auth).expect(200)).body;
    assert.equal(edl.duration,2);
    await request(app).get(base+'/stream').set(auth).set('Range','bytes=0-15').expect(206);
    await request(app).get(base+'/filmstrip?start=0&end=2&count=2').set(auth).expect(200);
    await request(app).get(base+'/waveform?start=0&end=2&buckets=16').set(auth).expect(200);
    edl.duration = 1.5;
    Object.assign(edl.tracks[0].items[0], { in:0.25, out:1.75, duration:1.5 });
    await request(app).put(endpoint).set(auth).set('If-Match','"1"').send({edl}).expect(200);
    const accepted = (await request(app).post(endpoint+'/render').set(auth).set('If-Match','"2"').send({}).expect(202)).body;
    await processRender({data:{shortId:row.id,userId:owner.id,delivery:accepted.delivery,attempt:1}});
    const ready = await Short.findOne({_id:row.id,userId:owner.id});
    assert.equal(ready.status,'ready');
    const probe = JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',ready.renderPath]));
    verifyOutput(probe,1.5);
    execFileSync('ffmpeg',['-v','error','-i',ready.renderPath,'-f','null','-']);
    console.log('manual export',probe.streams.map(({codec_name,width,height,duration}) => ({codec_name,width,height,duration})));
    await request(app).get('/api/shorts/'+row.id+'/file').set(auth).expect(200);
    // Exporting a ready manual draft allows creating a new manual draft without unique index collisions.
    const secondDraft = (await open(auth).expect(200)).body.short;
    assert.notEqual(secondDraft.editId,row.editId);
    const listed = (await request(app).get('/api/shorts').set(auth).expect(200)).body.shorts;
    assert.ok(listed.some(item => item.id === row.id && item.status === 'ready'));
    assert.ok(listed.some(item => item.id === secondDraft.id && item.status === 'draft'));
    await Short.deleteMany({userId:owner.id,videoId:video.id,renderKind:'manual'});
    await Edit.deleteMany({userId:owner.id,shortId:{$in:[row.id,secondDraft.id]}});
  } finally { await unlink(proxyPath); await unlink(audioPath).catch(() => {}); }
});

test('manual draft rejects incomplete ingest, active deletion, and invalid audio-only sources', async () => {
  const { copyFile, readFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { VideoDeletionJournal } = await import('../src/models/media.js');
  const audioOnlyId = new mongoose.Types.ObjectId();
  const audioOnlySrc = path.join(mediaRoot, `${randomUUID()}.mp4`);
  const audioOnlyHash = 'f'.repeat(64);
  const audioOnlyProxy = path.join(mediaRoot, `${audioOnlyId}-${audioOnlyHash.slice(0,16)}-proxy.mp4`);
  const audioOnlyWav = path.join(mediaRoot, `${audioOnlyId}-${audioOnlyHash.slice(0,16)}-audio.wav`);
  await Video.updateOne({_id:video.id,userId:owner.id},{$unset:{proxyPath:1,audioPath:1,ingest:1}});
  await request(app).post('/api/videos/'+video.id+'/manual-draft').set(auth).send({}).expect(409);

  await VideoDeletionJournal.create({
    userId: owner.id, videoId: video.id, operationType: 'delete',
    videoSnapshot: { _id: video.id, userId: owner.id }, permissionSnapshots: [], filePaths: [], quarantineFiles: [],
  });
  await request(app).post('/api/videos/'+video.id+'/manual-draft').set(auth).send({}).expect(409);
  await VideoDeletionJournal.deleteMany({ userId: owner.id, videoId: video.id });

  ffmpeg(['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','1','-c:a','aac',audioOnlySrc]);
  const realHash = createHash('sha256').update(await readFile(audioOnlySrc)).digest('hex');
  const realProxy = path.join(mediaRoot, `${audioOnlyId}-${realHash.slice(0,16)}-proxy.mp4`);
  const realWav = path.join(mediaRoot, `${audioOnlyId}-${realHash.slice(0,16)}-audio.wav`);
  try {
    await copyFile(audioOnlySrc, realProxy);
    await copyFile(audioOnlySrc, realWav);
    await Video.create({
      _id: audioOnlyId, userId: owner.id, title: 'Audio Only', sourceType: 'upload', status: 'uploaded',
      filePath: audioOnlySrc, proxyPath: realProxy, audioPath: realWav,
      ingest: { source: { sha256: realHash }, proxyHash: realHash, audioHash: realHash, thumbnailHash: realHash },
    });
    const invalidRes = await request(app).post('/api/videos/'+audioOnlyId+'/manual-draft').set(auth).send({}).expect(422);
    assert.equal(invalidRes.body.error.code, 'INVALID_VIDEO');
  } finally {
    await Video.deleteOne({ _id: audioOnlyId, userId: owner.id }).catch(() => {});
    await unlink(audioOnlySrc).catch(() => {});
    await unlink(realProxy).catch(() => {});
    await unlink(realWav).catch(() => {});
    await unlink(audioOnlyProxy).catch(() => {});
    await unlink(audioOnlyWav).catch(() => {});
  }
});
