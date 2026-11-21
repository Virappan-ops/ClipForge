import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useStore } from 'zustand';
import { login } from '../../services/videos.js';
import { loadRevision, useEditorAutosave } from '../../hooks/useEditorAutosave.js';
import Preview, { togglePlay } from '../../components/editor/Preview.jsx';
import { wantsShortcut } from '../../components/editor/timeline.js';
import Timeline from '../../components/editor/Timeline.jsx';
import ExportDialog from '../../components/editor/ExportDialog.jsx';
import CaptionsPanel from '../../components/editor/CaptionsPanel.jsx';
import { useEditorCaptions } from '../../hooks/useEditorCaptions.js';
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
  const { id } = useParams();
  return <Session key={id ?? 'example'} id={id} />;
}

function differences(local, remote, path = 'edl', lines = []) {
  if (local === remote || lines.length >= 12) return lines;
  if (local && remote && typeof local === 'object' && typeof remote === 'object') {
    for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
      differences(local[key], remote[key], path + '.' + key, lines);
    }
  } else {
    const describe = v => v === undefined ? '(absent)' : JSON.stringify(v).slice(0, 100);
    lines.push(path + ' — local ' + describe(local) + ', server ' + describe(remote));
  }
  return lines;
}

function Session({ id }) {
  const [store] = useState(() => createEditorStore(id ? null : example));
  const [token, setToken] = useState('');
  const [loginError, setLoginError] = useState('');
  const ui = useStore(store);
  useEditorAutosave(store, id, token);
  const caption = useEditorCaptions(id, token, ui, store);
  useEffect(() => {
    if (!id || !(ui.dirty || ui.saveStatus === 'saving')) return;
    const unload = event => { event.preventDefault(); event.returnValue = ''; };
    const navigate = event => {
      if (event.cancelable && event.destination.sameDocument && !window.confirm('Leave with unsaved timeline changes?')) event.preventDefault();
    };
    window.addEventListener('beforeunload', unload);
    window.navigation?.addEventListener('navigate', navigate);
    return () => {
      window.removeEventListener('beforeunload', unload);
      window.navigation?.removeEventListener('navigate', navigate);
    };
  }, [ui.dirty, ui.saveStatus, id]);
  if (id && !token) return <main><h1>Sign in to edit</h1><form onSubmit={async event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    try { setToken((await login(fields.get('email'), fields.get('password'))).accessToken); }
    catch (error) { setLoginError(error.message); }
  }}><label>Email <input required type="email" name="email" /></label>
    <label>Password <input required type="password" name="password" /></label><button>Sign in</button></form>
    {loginError && <p role="alert">{loginError}</p>}</main>;
  if (!ui.edl) return <p role="status">{ui.message || 'Loading timeline…'}</p>;
  const locked = ui.shortStatus !== 'draft';
  return <main className="editor-page" tabIndex={0} onKeyDown={event => {
    if (event.defaultPrevented || !wantsShortcut(event.target)) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault(); ui.history(event.shiftKey ? 'redo' : 'undo');
    } else if (event.code === 'Space' && !event.target.closest('button')) {
      event.preventDefault(); togglePlay(store);
    }
  }}>
    <h1>Timeline editor</h1>
    {!id && <p>Example timeline · Changes last for this session.</p>}
    {locked && <p role="status">Editing locked. This Short is {ui.shortStatus}.</p>}
    {id && <p role="status">Revision {ui.revision} · {ui.saveStatus === 'idle' ? (ui.dirty ? 'Unsaved changes' : 'Saved') : ui.saveStatus}</p>}
    {ui.saveStatus === 'error' && <p role="alert">{ui.message} <button onClick={() => store.setState({ saveStatus: 'idle' })}>Retry</button></p>}
    {ui.conflict && <section><h2>Server revision {ui.conflict.version}</h2>
      <p>Your local draft is preserved. First differing fields:</p>
      <ul>{differences(ui.edl, ui.conflict.edl).map(line => <li key={line}>{line}</li>)}</ul>
      <button onClick={() => loadRevision(store, ui.conflict)}>Discard local changes and load server revision</button>
      {!locked && <button onClick={() => store.setState({ saved: ui.conflict.edl, revision: ui.conflict.version,
        dirty: true, conflict: null, saveStatus: 'idle' })}>Overwrite server changes</button>}
    </section>}
    {id && <ExportDialog id={id} token={token} store={store} ui={ui} caption={caption} />}
    <Preview store={store} ui={ui} token={token} cues={caption.cues} />
    {id && <CaptionsPanel caption={caption} edl={ui.edl} onChange={ui.change} locked={locked} />}
    <button disabled={locked || !ui.past.length} onClick={() => ui.history('undo')}>Undo</button>
    <button disabled={locked || !ui.future.length} onClick={() => ui.history('redo')}>Redo</button>
    <fieldset disabled={locked}><Timeline edl={ui.edl} onChange={ui.change} store={store} /></fieldset>
  </main>;
}
