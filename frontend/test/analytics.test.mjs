import assert from 'node:assert/strict';
import test from 'node:test';
import { analyticsApi, displayMetric, topShorts } from '../src/services/analytics.js';

test('Analytics keeps observed zero and missing values distinct and ranks comparable windows only',()=>{
  assert.equal(displayMetric(0),'0');
  assert.equal(displayMetric(null),'Unavailable');
  const window={startDate:'2030-01-01',endDate:'2030-01-03',availableThrough:'2030-01-02'};
  const row=(id,views,changes={})=>({id,snapshot:{...window,views,...changes}});
  assert.deepEqual(topShorts([row('zero',0),row('recent',5),row('other',99,{availableThrough:'2030-01-03'}),
    row('stale',7,{stale:true})]).map(({id})=>id),['recent','zero']);
});

test('Analytics requests are authenticated and scoped to a selected channel',async()=>{
  const calls=[];
  const api=analyticsApi('fixture',async(url,options)=>{
    calls.push([url.pathname,options.method,options.headers.Authorization]);
    return options.method==='DELETE' ? new globalThis.Response(null,{status:204}) :
      globalThis.Response.json({rows:[]});
  });
  await api.report('channel');
  await api.deleteSnapshots('channel');
  assert.deepEqual(calls,[['/api/analytics/channels/channel','GET','Bearer fixture'],
    ['/api/analytics/channels/channel/snapshots','DELETE','Bearer fixture']]);
});
