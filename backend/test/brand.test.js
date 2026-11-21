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
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();
const { app } = await import('../src/app.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { User } = await import('../src/models/user.js');
const { BrandKit } = await import('../src/models/brand.js');
const { Video } = await import('../src/models/media.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { pngDimensions, normalizeLogo } = await import('../src/modules/brand/brand.media.js');
let owner,auth,foreign,source,video;
const api = '/api/brand';
const fields = {name:'Test brand',colors:['#2244EE','#AA3411'],watermark:{pos:'top-right',opacity:.5,scale:.2}};
const ffmpeg = (args,input) => execFileSync('ffmpeg',['-v','error',...args],{input,windowsHide:true,maxBuffer:8e6});
const png = () => ffmpeg(['-f','lavfi','-i','color=red:s=640x320','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']);
before(async () => {
  await mongoose.connect(process.env.MONGO_URI,{serverSelectionTimeoutMS:3000});
  const users = await User.create(['owner','foreign'].map(name => ({name,email:name+'@test.example',passwordHash:'unused'})));
  [owner] = users;
  [auth,foreign] = await Promise.all(users.map(async user => ({Authorization:'Bearer '+await signAccessToken(user.id)})));
  await mkdir(mediaRoot,{recursive:true});
  source = path.join(mediaRoot,randomUUID()+'.mp4');
  ffmpeg(['-f','lavfi','-i','color=red:s=160x90:d=1','-f','lavfi','-i','color=blue:s=160x90:d=1',
    '-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0','-c:v','libx264',source]);
  video = await Video.create({userId:owner.id,title:'Brand test',sourceType:'upload',filePath:source});
});
after(async () => {
  try { if (mongoose.connection.name === database) await mongoose.connection.dropDatabase(); }
  finally { await mongoose.disconnect(); if(source) await unlink(source); }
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
