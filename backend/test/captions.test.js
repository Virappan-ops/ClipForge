import assert from 'node:assert/strict';
import test from 'node:test';
import { captionCues } from '../../shared/edl/captions.mjs';
import { makeAss } from '../src/modules/shorts/ass.js';
import { shortEdl } from '../src/modules/shorts/edl.js';
import { renderArguments } from '../src/modules/shorts/shorts.media.js';

const base = shortEdl({ videoId:'a'.repeat(24), momentId:'b'.repeat(24), start:0, end:10, layout:'gameplay_full' },20);
const captions = { source:'c'.repeat(24), transcriptDigest:'a'.repeat(64), presetId:'classic-v1', offset:0 };
const word = (w,s,e,key) => ({ key,w,s,e });

test('caption mapping clips source words to trims and splits, repeats reordered ranges and leaves gaps clear', () => {
  const clip = base.tracks[0].items[0];
  const items = [
    { ...clip, id:'left', start:6, in:1, out:2, duration:1 },
    { ...clip, id:'right', start:7, in:2, out:3, duration:1 },
    { ...clip, id:'repeat', start:2, in:1, out:3, duration:2 },
  ];
  const edl = { ...base, captions:{...captions,wordOverrides:[word('edited',1.8,2.2,'0:1')]},
    tracks:[{...base.tracks[0],items}] };
  const cues = captionCues(edl,[word('first',0.7,1.3,'0:0'),word('old',1.9,2.1,'0:1'),
    word('last',2.8,3.1,'0:2'),word('zero',1.4,1.4,'0:3')]);
  assert.deepEqual(cues.flatMap(cue => cue.words.map(({w,s,e}) => [w,s,e])),[
    ['first',200,230],['edited',280,320],['last',380,400],
    ['first',600,630],['edited',680,700],['edited',700,720],['last',780,800],
  ]);
});

test('ASS generates preset styles and safe karaoke updates with deterministic overlap handling', () => {
  const edl = { ...base, captions };
  const cues = captionCues(edl,[word('hello {\\pos(0,0)}\nDialogue: x',1,1.5,'0:0'),
    word('world',1.3,1.6,'0:1'),word('again',1.7,1.9,'0:2')]);
  const script = makeAss(edl,cues);
  assert.match(script,/Style: Default,Arial,58,&H0051E4FF/);
  assert.match(script,/0:00:01.00,0:00:01.90/);
  assert.ok(script.includes('{\\kt0\\kf30}hello ｛＼pos(0,0)｝ Dialogue: x {\\kt30\\kf30}world {\\kt70\\kf20}again'));
  assert.equal(script.split('\n').filter(line => line.startsWith('Dialogue:')).length,1);
  assert.match(makeAss({...edl,captions:{...captions,presetId:'bold-v1'}},cues), /Style: Default,Arial,69,&H00F1FF73/);
});

test('captions-off configuration produces the exact existing argv and burn-in maps only the filtered video', () => {
  const metadata = { format:{ duration:'20' }, streams:[{ codec_type:'video',index:0,duration:'20' }] };
  const render = (edl,burn) => renderArguments('original.mp4',edl,metadata,'output.mp4',burn);
  assert.deepEqual(render({...base,captions:{...captions,enabled:false}}),render(base));
  assert.throws(() => render({...base,captions}),/captions/);
  const on = render({...base,captions},true);
  assert.ok(on[on.indexOf('-filter_complex')+1].includes('[v]ass=filename=captions.ass:fontsdir=C\\\\:/Windows/Fonts[captioned]'));
  assert.equal(on[on.indexOf('-map')+1],'[captioned]');
  assert.ok(on.includes('-sn'));
});
