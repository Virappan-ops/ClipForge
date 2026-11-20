import { createStore } from 'zustand/vanilla';

export function createEditorStore() {
  return createStore(set => ({
    selectedId: null, playhead: 0, zoom: 64, snapping: true, ripple: false,
    select: selectedId => set({ selectedId }),
    seek: playhead => set({ playhead }),
    changeZoom: factor => set(state => ({ zoom: Math.max(8, Math.min(512, state.zoom * factor)) })),
    toggleSnapping: () => set(state => ({ snapping: !state.snapping })),
  }));
}
