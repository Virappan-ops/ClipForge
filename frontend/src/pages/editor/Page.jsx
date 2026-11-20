import { useState } from 'react';
import Timeline from '../../components/editor/Timeline.jsx';
import { createEditorStore } from '../../store/editor.js';
import layouts from '../../../../backend/src/modules/shorts/layouts.json';

// A session-local example contains logical asset metadata only. No media is opened.
const example = {
  version: 1, id: 'example', fps: 30, resolution: [1080, 1920], duration: 20,
  assets: [{ id: 'source', kind: 'video', path: 'example:source', duration: 30 }],
  tracks: [
    { id: 'picture', type: 'video', items: [{ id: 'clip', assetId: 'source', start: 2, duration: 12, in: 4, out: 16 }] },
    { id: 'sound', type: 'audio', items: [] }, { id: 'titles', type: 'text', items: [] },
  ],
  captions: null, layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
  export: { format: 'mp4', width: 1080, height: 1920, fps: 30, bitrate: null },
};

export default function EditorPage() {
  const [edl, setEdl] = useState(example);
  const [store] = useState(createEditorStore);
  return <main className="editor-page">
    <h1>Timeline editor</h1>
    <p>Example timeline · Changes last for this session.</p>
    <Timeline edl={edl} onChange={setEdl} store={store} />
  </main>;
}
