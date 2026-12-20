import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createServer } from 'vite';
import { plannerDays } from '../src/hooks/usePlanner.js';
import { postTimes, socialApi } from '../src/services/social.js';

test('planner keeps the private upload and public release labels and timestamps distinct',()=>{
  const uploadAt='2030-04-01T10:00:00.000Z';
  const scheduledAt='2030-04-02T10:00:00.000Z';
  assert.deepEqual(postTimes({uploadAt,scheduledAt}),[
    {label:'Private upload time',time:uploadAt},
    {label:'Public release time',time:scheduledAt},
  ]);
  assert.equal(postTimes({uploadAt})[0].label,'Private upload time');
  assert.equal(postTimes({scheduledAt})[0].label,'Public release time');
});

test('a fully checked Planner form submits separate audience disclosure and confirmation values',async()=>{
  const page = new URL('../src/pages/planner/Page.jsx',import.meta.url);
  assert.match(await readFile(page,'utf8'),/<(?:select|AnimatedSelect)[\s\S]*?name="madeForKids"[\s\S]*?required/);
  const vite = await createServer({root:fileURLToPath(new URL('../',import.meta.url)),configFile:false,
    server:{middlewareMode:true,watch:null,ws:false},optimizeDeps:{noDiscovery:true},appType:'custom'});
  try {
    const {plannerUpload} = await vite.ssrLoadModule('/src/pages/planner/Page.jsx');
    const fields = new globalThis.FormData();
    for (const [key,value] of Object.entries({uploadAt:'2030-04-01T10:00',account:'channel',title:'Fixture',
      description:'',madeForKids:'no',rights:'on',channel:'on',metadata:'on',audience:'on',disclosures:'on'})) {
      fields.set(key,value);
    }
    const api = socialApi('fixture',undefined,async (_url,options)=>{
      const payload = JSON.parse(options.body);
      assert.equal(payload.madeForKids,false);
      assert.deepEqual(payload.checklist,{rights:true,channel:true,metadata:true,audience:true,disclosures:true});
      return globalThis.Response.json({post:{id:'scheduled-fixture'}},{status:202});
    });
    await api.upload(plannerUpload(fields,'short'));
    fields.set('madeForKids','yes');
    assert.equal(plannerUpload(fields,'short').madeForKids,true);
  } finally {
    await vite.close();
  }
});

test('planner month and week include the selected local day and use an owner-authenticated range',async()=>{
  const date=new Date(2030,3,3,12);
  assert.equal(plannerDays(date,'month').length,42);
  const week=plannerDays(date,'week');
  assert.equal(week.length,7);
  assert.ok(week.some(day=>day.toDateString()===date.toDateString()));
  const api=socialApi('fixture',undefined,async (url,options)=>{
    assert.equal(url.pathname,'/api/social/posts');
    assert.equal(url.searchParams.get('page'),'1');
    assert.equal(options.headers.Authorization,'Bearer fixture');
    return globalThis.Response.json({posts:[],hasMore:false});
  });
  await api.calendar(week[0].toISOString(),week.at(-1).toISOString(),1);
});
