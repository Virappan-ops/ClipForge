import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useSession } from '../../services/session.js';
import { useEffect, useState } from 'react';
import { useStore } from 'zustand';
import { editApi } from '../../services/edits.js';
import { loadRevision, useEditorAutosave } from '../../hooks/useEditorAutosave.js';
import Preview, { togglePlay } from '../../components/editor/Preview.jsx';
import { wantsShortcut } from '../../components/editor/timeline.js';
import Timeline from '../../components/editor/Timeline.jsx';
import ExportDialog from '../../components/editor/ExportDialog.jsx';
import CaptionsPanel from '../../components/editor/CaptionsPanel.jsx';
import ClipInspector from '../../components/editor/ClipInspector.jsx';
import AudioLibraryPanel from '../../components/editor/AudioLibraryPanel.jsx';
import MediaLibraryPanel from '../../components/editor/MediaLibraryPanel.jsx';
import EffectsPanel from '../../components/editor/EffectsPanel.jsx';
import { useEditorCaptions } from '../../hooks/useEditorCaptions.js';
import { Button } from '../../components/ui/Surfaces.jsx';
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
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [store] = useState(() => createEditorStore(id ? null : example));
  const [reEditing, setReEditing] = useState(false);
  const [reEditError, setReEditError] = useState('');
  const [libraryTab, setLibraryTab] = useState('video');
  const token = useSession(state => state.token);
  const ui = useStore(store);
  useEditorAutosave(store, id);
  const caption = useEditorCaptions(id, token, ui, store);
  async function handleReEdit() {
    if (!id || !token || reEditing) return;
    setReEditing(true);
    setReEditError('');
    try {
      const created = await editApi(id, token).reEdit();
      void queryClient.invalidateQueries({ queryKey: ['shorts'] });
      navigate('/editor/' + encodeURIComponent(created.editId));
    } catch (err) {
      setReEditError(err?.message || 'Could not create editable draft');
    } finally {
      setReEditing(false);
    }
  }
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
    {locked && (
      <p role="status">
        Editing locked. This Short is {ui.shortStatus}.
        {['ready', 'rejected'].includes(ui.shortStatus) && (
          <>
            {' '}
            <Button type="button" variant="secondary" disabled={reEditing} onClick={handleReEdit}>
              {reEditing ? 'Creating draft…' : 'Re-edit as draft'}
            </Button>
          </>
        )}
      </p>
    )}
    {reEditError && <p role="alert">{reEditError}</p>}
    {id && <p role="status">Revision {ui.revision} · {ui.saveStatus === 'idle' ? (ui.dirty ? 'Unsaved changes' : 'Saved') : ui.saveStatus}</p>}
    {ui.saveStatus === 'error' && <p role="alert">{ui.message} <Button type="button" variant="secondary" onClick={() => store.setState({ saveStatus: 'idle' })}>Retry</Button></p>}
    {ui.conflict && <section><h2>Server revision {ui.conflict.version}</h2>
      <p>Your local draft is preserved. First differing fields:</p>
      <ul>{differences(ui.edl, ui.conflict.edl).map(line => <li key={line}>{line}</li>)}</ul>
      <Button type="button" variant="secondary" onClick={() => loadRevision(store, ui.conflict)}>Discard local changes and load server revision</Button>
      {!locked && <Button type="button" variant="primary" onClick={() => store.setState({ saved: ui.conflict.edl, revision: ui.conflict.version,
        dirty: true, conflict: null, saveStatus: 'idle' })}>Overwrite server changes</Button>}
    </section>}
    {id && <ExportDialog id={id} token={token} store={store} ui={ui} caption={caption} onReEdit={handleReEdit} reEditing={reEditing} />}
    {!id && <p>Example timeline · <Link to="/shorts">Choose a Short to edit</Link></p>}
    <Preview store={store} ui={ui} token={token} cues={caption.cues} />
    {id && <CaptionsPanel caption={caption} edl={ui.edl} onChange={ui.change} locked={locked} />}
    {id && (
      <section aria-label="Editor media and tools">
        <div role="tablist" aria-label="Editor library panels" style={{ display: 'flex', gap: '0.4rem', margin: '0.5rem 0' }}>
          <Button
            type="button"
            role="tab"
            aria-selected={libraryTab === 'video'}
            variant={libraryTab === 'video' ? 'primary' : 'secondary'}
            onClick={() => setLibraryTab('video')}
          >
            Video Library
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={libraryTab === 'audio'}
            variant={libraryTab === 'audio' ? 'primary' : 'secondary'}
            onClick={() => setLibraryTab('audio')}
          >
            Audio &amp; SFX
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={libraryTab === 'effects'}
            variant={libraryTab === 'effects' ? 'primary' : 'secondary'}
            onClick={() => setLibraryTab('effects')}
          >
            Effects (45)
          </Button>
        </div>
        {libraryTab === 'video' && (
          <MediaLibraryPanel
            token={token}
            edl={ui.edl}
            playhead={ui.playhead}
            onChange={ui.change}
            locked={locked}
            onSelect={ui.select}
            revision={ui.revision}
          />
        )}
        {libraryTab === 'audio' && (
          <AudioLibraryPanel
            token={token}
            edl={ui.edl}
            playhead={ui.playhead}
            onChange={ui.change}
            locked={locked}
            onSelect={ui.select}
            revision={ui.revision}
            onOpenProject={(targetEditId) => navigate('/editor/' + encodeURIComponent(targetEditId))}
          />
        )}
        {libraryTab === 'effects' && (
          <EffectsPanel
            edl={ui.edl}
            playhead={ui.playhead}
            onChange={ui.change}
            locked={locked}
            onSelect={ui.select}
          />
        )}
      </section>
    )}
    <Button type="button" variant="secondary" disabled={locked || !ui.past.length} onClick={() => ui.history('undo')}>Undo</Button>
    <Button type="button" variant="secondary" disabled={locked || !ui.future.length} onClick={() => ui.history('redo')}>Redo</Button>
    <ClipInspector edl={ui.edl} ui={ui} store={store} locked={locked} />
    <fieldset disabled={locked}><Timeline edl={ui.edl} onChange={ui.change} store={store} /></fieldset>
  </main>;
}
