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
