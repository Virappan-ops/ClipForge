import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createEditorStore } from '../src/store/editor.js';
import { startAutosave, loadRevision } from '../src/hooks/useEditorAutosave.js';
import { activeItems, videoId } from '../src/components/editor/preview.js';

const row = (version, id) => ({ version, edl: { id, duration: 10 }, shortStatus: 'draft' });

test('autosave waits for an inspector gesture and saves only the committed document', async () => {
  const store = createEditorStore(), writes=[];
  loadRevision(store,row(1,'base'));
  const stop=startAutosave(store,{save:async edl => {writes.push(edl.id); return row(2,edl.id);}},1);
  try {
    store.getState().change(row(1,'dirty').edl);
    store.getState().previewChange(row(1,'preview').edl);
    await wait(20);
    assert.deepEqual(writes,[]);
    store.getState().change(store.getState()._undoBase);
    await until(()=>writes.length);
    assert.deepEqual(writes,['dirty']);
  } finally {stop();}
});
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await wait(5);
  }
  assert.fail('Timed out waiting for autosave');
}
test('lost PUT response is acknowledged by GET and later edits save against the acknowledged revision', async () => {
  const store = createEditorStore();
  let server = row(1,'a'), finish;
  const revisions = [];
  loadRevision(store, server);
  const stop = startAutosave(store, {
    read: async () => server,
    async save(edl, version) {
      revisions.push(version);
      server = { ...server, edl, version: version + 1 };
      if (version === 1) {
        await new Promise(resolve => { finish = resolve; });
        throw new Error('connection lost');
      }
      return server;
    },
  }, 1);
  try {
    store.getState().change(row(1,'b').edl);
    await until(() => finish);
    store.getState().change(row(1,'c').edl);
    finish();
    await until(() => !store.getState().dirty);
    assert.deepEqual(revisions, [1,2]);
    assert.equal(store.getState().edl.id,'c');
    assert.equal(store.getState().conflict,null);
    store.getState().history('undo');
    assert.equal(store.getState().edl.id,'b');
  } finally { stop(); }
});
test('409 preserves local edits, records server comparison revision and suspends saves', async () => {
  const store = createEditorStore();
  loadRevision(store, row(1,'a'));
  let calls = 0;
  const stop = startAutosave(store, { read: async () => row(2,'server'), save: async () => {
    calls++; throw Object.assign(new Error('Conflict'), { status: 409 });
  } }, 1);
  try {
    store.getState().change(row(1,'local').edl);
    await until(() => store.getState().conflict);
    assert.equal(store.getState().edl.id,'local');
    assert.equal(store.getState().conflict.version,2);
    store.getState().change(row(1,'newer').edl);
    await wait(20);
    assert.equal(calls,1);
    assert.equal(store.getState().dirty,true);
  } finally { stop(); }
});
test('history is bounded to 200 commits, excludes UI state, and invalidates redo on branching', () => {
  const store = createEditorStore(row(1,'a').edl);
  for (let i = 0; i < 210; i++) store.getState().change(row(1,String(i)).edl);
  assert.equal(store.getState().past.length,200);
  store.getState().seek(4);
  store.getState().history('undo');
  assert.equal(store.getState().playhead,4);
  store.getState().history('redo');
  assert.equal(store.getState().edl.id,'209');
  store.getState().history('undo');
  store.getState().change(row(1,'branch').edl);
  assert.equal(store.getState().future.length,0);
});
test('preview uses half-open clip intervals, trimmed source time and logical proxy IDs only', () => {
  const edl = { assets: [{ id: 'v', path: 'video:'+'a'.repeat(24) }], tracks: [{ type: 'video',
    items: [{ assetId:'v', start:2, duration:4, in:5, speed:2 }] }] };
  assert.deepEqual(activeItems(edl,1),[]);
  const [layer] = activeItems(edl,3.5);
  assert.equal(layer.sourceTime,8);
  assert.equal(videoId(layer.asset),'a'.repeat(24));
  assert.equal(videoId({ path:'file:///secret' }),undefined);
  assert.deepEqual(activeItems(edl,6),[]);
});
