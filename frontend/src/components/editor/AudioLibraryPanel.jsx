import { useCallback, useEffect, useRef, useState } from 'react';
import {
  deleteAudioAsset,
  hideAudioAsset,
  listAudioAssets,
  restoreAudioAsset,
  uploadAudioAsset,
} from '../../services/assets.js';
import { addAudioAssetClip } from './timeline.js';
import { Button } from '../ui/Surfaces.jsx';

export default function AudioLibraryPanel({
  token,
  edl,
  playhead = 0,
  onChange,
  locked,
  onSelect,
  revision,
  onOpenProject,
}) {
  const [assets, setAssets] = useState([]);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [showHidden, setShowHidden] = useState(false);
  const [storageBytes, setStorageBytes] = useState(0);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState('audio');
  const [file, setFile] = useState(null);
  const [error, setError] = useState('');
  const fileRef = useRef(null);
  const latestRequest = useRef(0);

  const reloadAssets = useCallback(async (signal) => {
    if (!token) return;
    const request = ++latestRequest.current;
    setLoading(true);
    try {
      const data = await listAudioAssets(token, { includeHidden: showHidden, signal });
      if (signal?.aborted || request !== latestRequest.current) return;
      setAssets(Array.isArray(data?.assets) ? data.assets : []);
      setHiddenCount(Number(data?.hiddenCount) || 0);
      setStorageBytes(Number(data?.audioStorageBytes) || 0);
      setError('');
    } catch (err) {
      if (!signal?.aborted && request === latestRequest.current) setError(err?.message || 'Failed to load audio assets');
    } finally {
      if (!signal?.aborted && request === latestRequest.current) setLoading(false);
    }
  }, [token, showHidden]);

  useEffect(() => {
    if (!token) return undefined;
    const controller = new AbortController();
    void reloadAssets(controller.signal);
    return () => controller.abort();
  }, [token, showHidden, revision, reloadAssets]);

  const awaitingRender = assets.some(asset => asset.activeRenderBlocked);
  useEffect(() => {
    if (!token) return undefined;
    const controller = new AbortController();
    const refresh = () => { if (!document.hidden) void reloadAssets(controller.signal); };
    window.addEventListener('focus', refresh);
    const timer = awaitingRender ? window.setInterval(refresh, 10000) : undefined;
    return () => {
      controller.abort();
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
    };
  }, [token, awaitingRender, reloadAssets]);

  async function handleUpload(event) {
    event.preventDefault();
    if (!token || !file || uploading) return;
    setUploading(true);
    setError('');
    try {
      await uploadAudioAsset(token, { title: title.trim() || undefined, kind }, file);
      setTitle('');
      setFile(null);
      if (fileRef.current) fileRef.current.value = '';
      await reloadAssets();
    } catch (err) {
      setError(err?.message || 'Audio upload failed');
    } finally {
      setUploading(false);
    }
  }

  function handleAddToTimeline(assetDoc) {
    const res = addAudioAssetClip(edl, assetDoc, { start: playhead });
    if (res.error) {
      setError(res.error);
      return;
    }
    setError('');
    onChange(res.edl);
    if (res.clip?.id) onSelect?.(res.clip.id);
  }

  async function handleHide(assetDoc) {
    if (!token || busyId) return;
    setBusyId(assetDoc._id);
    setError('');
    try {
      await hideAudioAsset(token, assetDoc._id);
      await reloadAssets();
    } catch (err) {
      setError(err?.message || 'Failed to hide audio asset');
    } finally {
      setBusyId('');
    }
  }

  async function handleRestore(assetDoc) {
    if (!token || busyId) return;
    setBusyId(assetDoc._id);
    setError('');
    try {
      await restoreAudioAsset(token, assetDoc._id);
      await reloadAssets();
    } catch (err) {
      setError(err?.message || 'Failed to restore audio asset');
    } finally {
      setBusyId('');
    }
  }

  async function handleDelete(assetDoc) {
    if (!token || busyId) return;
    setBusyId(assetDoc._id);
    setError('');
    try {
      await deleteAudioAsset(token, assetDoc._id);
      await reloadAssets();
    } catch (err) {
      setError(err?.message || 'Failed to delete audio asset');
    } finally {
      setBusyId('');
    }
  }

  return (
    <section className="audio-library" aria-label="Audio library">
      <div className="clip-inspector-head">
        <h2>Audio library</h2>
        <span className="clip-inspector-row">
          <span className="clip-inspector-meta">
            {(storageBytes / (1024 * 1024)).toFixed(2)} MiB stored
          </span>
          {(hiddenCount > 0 || showHidden) && (
            <Button type="button" variant="secondary" onClick={() => setShowHidden((prev) => !prev)}>
              {showHidden ? `Hide hidden audio (${hiddenCount})` : `Show hidden audio (${hiddenCount})`}
            </Button>
          )}
        </span>
      </div>
      {error && <p role="alert" className="clip-inspector-error">{error}</p>}
      <form className="clip-inspector-row" onSubmit={handleUpload}>
        <label>
          File
          <input
            ref={fileRef}
            aria-label="Audio file"
            type="file"
            accept=".mp3,.wav,.m4a,.aac,.ogg,.flac,audio/*"
            disabled={uploading}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </label>
        <label>
          Title
          <input
            aria-label="Audio title"
            type="text"
            value={title}
            maxLength={200}
            disabled={uploading}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Background music or SFX"
          />
        </label>
        <label>
          Type
          <select aria-label="Audio type" value={kind} disabled={uploading} onChange={(e) => setKind(e.target.value)}>
            <option value="audio">Music</option>
            <option value="sfx">SFX</option>
          </select>
        </label>
        <Button type="submit" variant="secondary" disabled={uploading || !file}>
          {uploading ? 'Uploading…' : 'Upload audio'}
        </Button>
      </form>
      {loading ? (
        <p role="status">Loading audio library…</p>
      ) : assets.length === 0 ? (
        <p className="clip-inspector-empty">
          {hiddenCount > 0 ? 'All uploaded audio clips are hidden from the library.' : 'No uploaded audio clips yet.'}
        </p>
      ) : (
        <ul className="audio-library-list">
          {assets.map((assetDoc) => {
            const usage = Array.isArray(assetDoc.usage) ? assetDoc.usage : [];
            const inUse = usage.length > 0;
            const canDelete = Boolean(assetDoc.canDelete ?? (!inUse && !assetDoc.activeRenderBlocked));
            const isHidden = Boolean(assetDoc.hiddenFromLibrary);
            return (
              <li key={assetDoc._id} className="audio-library-item">
                <div>
                  <span>
                    <strong>{assetDoc.title || assetDoc.originalName || assetDoc._id}</strong>
                    {' · '}
                    {assetDoc.kind}
                    {' · '}
                    {Number(assetDoc.meta?.duration || 0).toFixed(2)}s
                    {isHidden ? ' · (Hidden)' : ''}
                  </span>
                  {inUse && (
                    <div className="clip-inspector-meta">
                      Used in:{' '}
                      {usage.map((u, idx) => (
                        <span key={`${u.shortId}-${u.editId}`}>
                          {idx > 0 ? ', ' : ''}
                          {onOpenProject ? (
                            <button type="button" onClick={() => onOpenProject(u.editId)}>
                              {u.title} ({u.status})
                            </button>
                          ) : (
                            <a href={`/editor/${encodeURIComponent(u.editId)}`}>{u.title} ({u.status})</a>
                          )}
                        </span>
                      ))}
                      {' — permanent delete disabled while referenced; hide to keep exports intact.'}
                    </div>
                  )}
                  {!inUse && assetDoc.activeRenderBlocked && (
                    <div className="clip-inspector-meta">
                      Deletion paused while a render’s source edit cannot be verified.
                    </div>
                  )}
                </div>
                <span className="clip-inspector-tabs">
                  {!isHidden && (
                    <Button type="button" variant="secondary" disabled={locked} onClick={() => handleAddToTimeline(assetDoc)}>
                      Add at playhead
                    </Button>
                  )}
                  {!isHidden ? (
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busyId === assetDoc._id}
                      onClick={() => handleHide(assetDoc)}
                    >
                      Hide from library
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busyId === assetDoc._id}
                      onClick={() => handleRestore(assetDoc)}
                    >
                      Restore to library
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={!canDelete || busyId === assetDoc._id}
                    title={canDelete ? 'Permanently delete audio file from disk' : 'Cannot permanently delete while referenced by a project or during active render'}
                    onClick={() => handleDelete(assetDoc)}
                  >
                    Delete permanently
                  </Button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
