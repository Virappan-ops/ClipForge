import assert from 'node:assert/strict';
import test from 'node:test';
import { brandApi } from '../src/services/brand.js';

test('Brand Studio uploads PNG as authenticated multipart and downloads the generated response as a Blob', async () => {
  const calls = [];
  const api = brandApi('fixture',undefined,async (url,options) => {
    calls.push({url,options});
    return url.pathname.endsWith('/thumbnail')
      ? new globalThis.Response('png',{headers:{'Content-Type':'image/png'}})
      : globalThis.Response.json({kit:{hasLogo:true}});
  });
  const file = new globalThis.Blob(['fixture'],{type:'image/png'});
  assert.equal((await api.upload('kit',file)).kit.hasLogo,true);
  assert.equal(calls[0].options.headers.Authorization,'Bearer fixture');
  assert.equal(calls[0].options.body.get('logo').type,'image/png');
  const input = {videoId:'video',kitId:'kit',seconds:1.25,template:'clutch',title:'Highlight'};
  const output = await api.thumbnail(input);
  assert.equal(output.type,'image/png');
  assert.deepEqual(JSON.parse(calls[1].options.body),input);
  assert.equal(calls[1].options.headers.Authorization,'Bearer fixture');
});
