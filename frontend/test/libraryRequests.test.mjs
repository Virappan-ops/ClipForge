import assert from 'node:assert/strict';
import test from 'node:test';
import {listVideos,uploadVideo,deleteVideo} from '../src/services/videos.js';

test('Library filters, selected file and confirmed removal use authenticated requests',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url,options});
    return globalThis.Response.json({});
  });
  const filters={page:2,limit:20,search:'highlights',creator:'Alex',game:'gta6',status:'uploaded',from:'2026-11-01',to:'2026-11-26'};
  await listVideos('fixture',filters);
  assert.deepEqual(Object.fromEntries(calls[0].url.searchParams),{...filters,page:'2',limit:'20'});
  const file=new globalThis.File(['fixture'],'capture.mp4',{type:'video/mp4'});
  await uploadVideo('fixture',{title:'Capture',type:'licensed',evidenceNote:'Owner permission'},file);
  assert.equal(calls[1].options.body.get('video').name,'capture.mp4');
  assert.equal(calls[1].options.body.get('evidenceNote'),'Owner permission');
  await deleteVideo('fixture','record-id');
  assert.equal(calls[2].url.pathname,'/api/videos/record-id');
  assert.equal(calls[2].options.method,'DELETE');
  assert.ok(calls.every(({options})=>options.headers.Authorization==='Bearer fixture'));
});
