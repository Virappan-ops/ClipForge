import assert from 'node:assert/strict';
import test from 'node:test';
import { checks,socialApi } from '../src/services/social.js';

test('Social Hub uses authenticated private upload, separate confirmation and a folder-style export package',async()=>{
  const sent=[];
  const files=['video.mp4','metadata.json','thumbnail.png','youtube.txt','tiktok.txt','instagram.txt','facebook.txt'];
  const api=socialApi('fixture',undefined,async (url,options)=>{
    sent.push({url,options});
    return globalThis.Response.json({post:{status:'private_review'},files});
  });
  const checklist=Object.fromEntries(Object.keys(checks).map(key=>[key,true]));
  const metadata={title:'Example',description:'Fixture',hashtags:[]};
  await api.upload({...metadata,shortId:'short',accountId:'channel',checklist});
  assert.equal(sent.length,1);
  assert.equal(sent[0].url.pathname,'/api/social/posts');
  assert.ok(!JSON.parse(sent[0].options.body).visibility);
  await api.visibility('post',{action:'schedule',confirm:true,checklist,publishAt:'2030-01-01T00:00:00.000Z'});
  assert.equal(sent[1].url.pathname,'/api/social/posts/post/visibility');
  assert.equal(JSON.parse(sent[1].options.body).confirm,true);
  assert.deepEqual((await api.package('short','manifest',metadata)).files,files);
  assert.ok(sent.every(({options})=>options.headers.Authorization==='Bearer fixture'));
});

test('Social Hub retries an existing Post without sending replacement upload data',async()=>{
  const api=socialApi('fixture',undefined,async (url,options)=>{
    assert.equal(url.pathname,'/api/social/posts/existing-post/retry');
    assert.equal(options.method,'POST');
    assert.equal(options.body,undefined);
    assert.equal(options.headers.Authorization,'Bearer fixture');
    return globalThis.Response.json({post:{id:'existing-post',status:'queued',canRetry:false}},{status:202});
  });
  assert.deepEqual((await api.retry('existing-post')).post,{id:'existing-post',status:'queued',canRetry:false});
});
