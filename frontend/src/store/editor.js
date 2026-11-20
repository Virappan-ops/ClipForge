import { createStore } from 'zustand/vanilla';

export function equalDocument(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(k => Object.hasOwn(b, k) && equalDocument(a[k], b[k]));
}

export function createEditorStore(initial = null) {
  return createStore(set => ({
    edl: initial, saved: initial, revision: null, shortStatus: 'draft', dirty: false,
    past: [], future: [], saveStatus: 'idle', conflict: null, playing: false,
    change: edl => set(s => {
      if (s.shortStatus !== 'draft' || equalDocument(s.edl, edl)) return s;
      return { edl, dirty: !equalDocument(edl, s.saved), past: [...s.past.slice(-199), s.edl], future: [] };
    }),
    history: direction => set(s => {
      const undo = direction === 'undo';
      const from = undo ? 'past' : 'future';
      const to = undo ? 'future' : 'past';
      const edl = s[from].at(-1);
      if (!edl || s.shortStatus !== 'draft') return s;
      return { edl, dirty: !equalDocument(edl, s.saved), [from]: s[from].slice(0, -1),
        [to]: [...s[to].slice(-199), s.edl], selectedId: null, playhead: Math.min(s.playhead, edl.duration) };
    }),
    selectedId: null, playhead: 0, zoom: 64, snapping: true, ripple: false,
    select: selectedId => set({ selectedId }),
    seek: playhead => set({ playhead }),
    changeZoom: factor => set(state => ({ zoom: Math.max(8, Math.min(512, state.zoom * factor)) })),
    toggleSnapping: () => set(state => ({ snapping: !state.snapping })),
  }));
}
