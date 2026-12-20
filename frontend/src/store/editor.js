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
    adjusting: false, _undoBase: null,
    previewChange: edl => set(s => {
      if (s.shortStatus !== 'draft') return s;
      const playhead = Math.min(s.playhead, edl.duration);
      return {
        edl,
        adjusting: true,
        _undoBase: s._undoBase ?? s.edl,
        playhead,
        ...(playhead >= edl.duration ? { playing: false } : {}),
      };
    }),
    change: edl => set(s => {
      const prevBase = s._undoBase ?? s.edl;
      if (s.shortStatus !== 'draft' || equalDocument(prevBase, edl)) {
        return s.adjusting ? { edl: prevBase, adjusting: false, _undoBase: null } : s;
      }
      const playhead = Math.min(s.playhead, edl.duration);
      return {
        edl,
        dirty: !equalDocument(edl, s.saved),
        past: [...s.past.slice(-199), prevBase],
        future: [],
        adjusting: false,
        _undoBase: null,
        playhead,
        ...(playhead >= edl.duration ? { playing: false } : {}),
      };
    }),
    history: direction => set(s => {
      const undo = direction === 'undo';
      const from = undo ? 'past' : 'future';
      const to = undo ? 'future' : 'past';
      const edl = s[from].at(-1);
      const current = s._undoBase ?? s.edl;
      if (!edl || s.shortStatus !== 'draft') return s;
      const boundary = s.selectedTransitionBoundaryId;
      const keepBoundary = boundary && edl.tracks.some(track => track.type === 'video' && track.items.some(item => item.id === boundary));
      return { edl, dirty: !equalDocument(edl, s.saved), [from]: s[from].slice(0, -1),
        [to]: [...s[to].slice(-199), current], selectedId: keepBoundary ? boundary : null, selectedTransitionBoundaryId: keepBoundary ? boundary : null,
        adjusting: false, _undoBase: null,
        playhead: Math.min(s.playhead, edl.duration) };
    }),
    selectedId: null, playhead: 0, seekRevision: 0, zoom: 64, snapping: true, ripple: false,
    colorClipboard: null, compareOriginal: false,
    selectedTransitionBoundaryId: null, transitionClipboard: null,
    select: selectedId => set({ selectedId, selectedTransitionBoundaryId: null }),
    selectTransitionBoundary: (boundaryId, selectedId) => set(s => ({
      selectedTransitionBoundaryId: boundaryId,
      selectedId: selectedId !== undefined ? selectedId : s.selectedId,
    })),
    setTransitionClipboard: transitionClipboard => set({ transitionClipboard }),
    seek: playhead => set(s => ({ playhead, seekRevision: s.seekRevision + 1 })),
    setColorClipboard: colorClipboard => set({ colorClipboard }),
    setCompareOriginal: compareOriginal => set({ compareOriginal: Boolean(compareOriginal) }),
    changeZoom: factor => set(state => ({ zoom: Math.max(8, Math.min(512, state.zoom * factor)) })),
    toggleSnapping: () => set(state => ({ snapping: !state.snapping })),
  }));
}
