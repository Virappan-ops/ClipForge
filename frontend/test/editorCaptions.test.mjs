import assert from 'node:assert/strict';
import test from 'node:test';
import { captionCues } from '../../shared/edl/captions.mjs';
import { createEditorStore } from '../src/store/editor.js';

test('caption overrides follow editor undo and toggling off keeps the saved word edits', () => {
  const edl = {fps:30,captions:null,tracks:[{type:'video',items:[{start:1,duration:2,in:0,out:2}]}]};
  const source = [{key:'0:0',w:'original',s:.5,e:1}];
  const store = createEditorStore(edl);
  const config = {offset:0, wordOverrides:[{key:'0:0',w:'edited',s:.6,e:1}]};
  store.getState().change({...edl,captions:config});
  assert.deepEqual(captionCues(store.getState().edl,source),[{s:160,e:200,words:[{w:'edited',s:160,e:200}]}]);
  store.getState().change({...edl,captions:{...config,enabled:false}});
  assert.deepEqual(captionCues(store.getState().edl,source),[]);
  assert.deepEqual(store.getState().edl.captions.wordOverrides,config.wordOverrides);
  store.getState().history('undo');
  assert.equal(captionCues(store.getState().edl,source)[0].words[0].w,'edited');
});

test('captions synchronize accurately across constant speed and variable speedCurve segments', async () => {
  const { compileClipTiming } = await import('../../shared/edl/timing.mjs');
  const curve = { ease: 'linear', points: [{ t: 0, v: 0.5 }, { t: 2, v: 2 }] };
  const clip = { id: 'c', assetId: 's', start: 1, in: 0, out: 2, duration: 2, speed: 1, speedCurve: curve };
  clip.duration = compileClipTiming(clip).duration;
  const edl = {
    fps: 30,
    captions: { enabled: true, source: 'transcript', presetId: 'classic-v1', offset: 0, wordOverrides: [] },
    tracks: [{ type: 'video', items: [clip] }],
  };
  const source = [
    { key: '0:0', w: 'SlowHalf', s: 0, e: 1 },
    { key: '0:1', w: 'FastEnd', s: 1.5, e: 2 },
  ];
  const cues = captionCues(edl, source);
  const words = cues.flatMap(c => c.words);
  assert.equal(words.length, 2);
  // Clip starts at 1.0s (= 100cs), SlowHalf ends around source 1s (~1.22s output -> ~222cs total)
  assert.equal(words[0].w, 'SlowHalf');
  assert.equal(words[0].s, 100);
  assert.ok(words[0].e > 210 && words[0].e < 235);
  assert.equal(words[1].w, 'FastEnd');
  assert.ok(words[1].e > words[1].s);
});
