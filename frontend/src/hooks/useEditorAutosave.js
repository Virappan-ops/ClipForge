import { useSession } from '../services/session.js';
import { useEffect } from 'react';
import { equalDocument } from '../store/editor.js';
import { editApi } from '../services/edits.js';

export function loadRevision(store, row) {
  store.setState({ edl: row.edl, saved: row.edl, revision: row.version, editRevision: row.editRevision, shortStatus: row.shortStatus,
    adjusting: false, _undoBase: null, dirty: false, saveStatus: 'idle', conflict: null, past: [], future: [], selectedId: null, playhead: 0, playing: false });
}

export function startAutosave(store, api, delay = 1500) {
  let timer, closed = false, busy = false, uncertain = null;
  function acknowledge(row) {
    store.setState(s => ({ saved: row.edl, revision: row.version, editRevision: row.editRevision, shortStatus: row.shortStatus,
      dirty: !equalDocument(s._undoBase ?? s.edl, row.edl), saveStatus: 'idle', conflict: null }));
  }
  async function save() {
    const s = store.getState();
    if (closed || busy || s.adjusting || s.saveStatus !== 'idle' || (!s.dirty && !uncertain) || s.shortStatus !== 'draft') return;
    busy = true;
    store.setState({ saveStatus: 'saving' });
    try {
      if (!uncertain) {
        try {
          const row = await api.save(s.edl, s.revision);
          if (!closed) acknowledge(row);
          return;
        } catch (error) {
          if (error.status && error.status < 500 && error.status !== 409) throw error;
          uncertain = { edl: s.edl, revision: s.revision, conflict: error.status === 409 };
        }
      }
      const row = await api.read();
      if (closed) return;
      const sent = uncertain;
      uncertain = null;
      if (!sent.conflict && row.version === sent.revision + 1 && equalDocument(row.edl, sent.edl)) acknowledge(row);
      else if (!sent.conflict && row.shortStatus === 'draft' && row.version === sent.revision) {
        throw new Error('Save was not applied. Retry when ready.');
      } else store.setState({ saveStatus: 'conflict', conflict: row, shortStatus: row.shortStatus });
    } catch (error) {
      if (!closed) store.setState({ saveStatus: 'error', message: error.message });
    } finally {
      busy = false;
      schedule();
    }
  }
  function schedule() {
    clearTimeout(timer);
    const s = store.getState();
    if (!closed && !busy && !s.adjusting && (s.dirty || uncertain) && s.saveStatus === 'idle' && s.shortStatus === 'draft') timer = setTimeout(save, delay);
  }
  const unsubscribe = store.subscribe((s, prev) => {
    if (s.adjusting !== prev.adjusting || s.edl !== prev.edl || s.dirty !== prev.dirty || s.saveStatus !== prev.saveStatus) schedule();
  });
  schedule();
  return () => { closed = true; clearTimeout(timer); unsubscribe(); };
}

export function useEditorAutosave(store, id) {
  const owner = useSession(state => state.user?.id);
  useEffect(() => {
    if (!id || !owner) return;
    const controller = new AbortController();
    const api = editApi(id, () => useSession.getState().user?.id === owner ? useSession.getState().token : '', controller.signal);
    let stop;
    api.read().then(row => {
      if (controller.signal.aborted) return;
      loadRevision(store, row);
      stop = startAutosave(store, api);
    }).catch(error => {
      if (!controller.signal.aborted) store.setState({ saveStatus: 'error', message: error.message });
    });
    return () => { stop?.(); controller.abort(); };
  }, [store, id, owner]);
}
