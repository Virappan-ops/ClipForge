import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchVideoThumbnailBlobUrl,
  listVideos,
  uploadVideoWithProgress,
} from '../../services/videos.js';
import { addVideoAssetClip, removeUnusedVideoAsset } from './timeline.js';
import { Button } from '../ui/Surfaces.jsx';

const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm)$/i;

function VideoThumb({ token, videoId, hasThumbnail, title }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    if (!token || !videoId || !hasThumbnail) return undefined;
    const controller = new AbortController();
    let created = null;
    fetchVideoThumbnailBlobUrl(token, videoId, controller.signal)
      .then((blobUrl) => {
        if (controller.signal.aborted) {
          if (blobUrl) URL.revokeObjectURL(blobUrl);
          return;
        }
        created = blobUrl;
        setUrl(blobUrl);
      })
      .catch(() => {});
    return () => {
      controller.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [token, videoId, hasThumbnail]);

  if (url) {
    return <img src={url} alt={title || 'Video thumbnail'} width={80} height={45} style={{ objectFit: 'cover', borderRadius: 4 }} />;
  }
  return (
    <span
      aria-hidden="true"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 80,
        height: 45,
        borderRadius: 4,
        background: 'var(--bg-subtle, rgba(128,128,128,0.16))',
        fontSize: '0.7rem',
      }}
    >
      Video
    </span>
  );
}

function defaultTitleForFile(file, prefix) {
  const stem = String(file?.name || 'Imported clip').replace(VIDEO_EXT_RE, '').slice(0, 120) || 'Imported clip';
  const cleanPrefix = prefix.trim();
  return cleanPrefix ? `${cleanPrefix} - ${stem}`.slice(0, 200) : stem;
}

export default function MediaLibraryPanel({
  token,
  edl,
  playhead = 0,
  onChange,
  locked,
  onSelect,
  revision,
}) {
  const [videos, setVideos] = useState([]);
  const [loading, setLoading] = useState(false);
  const [permission, setPermission] = useState('self-recorded');
  const [titlePrefix, setTitlePrefix] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const [uploads, setUploads] = useState([]);
  const [error, setError] = useState('');
  const inputRef = useRef(null);
  const latestReq = useRef(0);
  const fileMapRef = useRef(new Map());

  const reloadVideos = useCallback(async (signal) => {
    if (!token) return;
    const req = ++latestReq.current;
    setLoading(true);
    try {
      const data = await listVideos(token, { includeUsage: 1, limit: 50 }, signal);
      if (signal?.aborted || req !== latestReq.current) return;
      const list = Array.isArray(data?.videos) ? data.videos : [];
      setVideos(list);
      setUploads(prev => prev.map((u) => {
        const matched = u.videoId ? list.find(v => String(v._id) === String(u.videoId)) : null;
        return matched ? { ...u, status: matched.status || u.status } : u;
      }));
      setError('');
    } catch (err) {
      if (!signal?.aborted && req === latestReq.current) {
        setError(err?.message || 'Failed to load video library.');
      }
    } finally {
      if (!signal?.aborted && req === latestReq.current) setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (!token) return undefined;
    const controller = new AbortController();
    void reloadVideos(controller.signal);
    return () => controller.abort();
  }, [token, revision, reloadVideos]);

  const anyProcessing = videos.some(v => v.status === 'uploading' || v.status === 'processing') ||
    uploads.some(u => u.status === 'uploading' || u.status === 'processing');

  useEffect(() => {
    if (!token || !anyProcessing) return undefined;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      if (!document.hidden) void reloadVideos(controller.signal);
    }, 3000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [token, anyProcessing, reloadVideos]);

  const uploadSingle = useCallback(async (queueItem, file) => {
    setUploads(prev => prev.map(u => u.id === queueItem.id
      ? { ...u, status: 'uploading', progress: 0, error: '' }
      : u));
    try {
      const created = await uploadVideoWithProgress(
        token,
        {
          title: queueItem.title,
          game: 'gta6',
          type: queueItem.permission,
        },
        file,
        (pct) => {
          setUploads(prev => prev.map(u => u.id === queueItem.id ? { ...u, progress: pct } : u));
        },
      );
      const createdDoc = created?.video ?? created;
      setUploads(prev => prev.map(u => u.id === queueItem.id
        ? { ...u, status: createdDoc?.status || 'processing', progress: 100, videoId: createdDoc?._id || '' }
        : u));
      await reloadVideos();
    } catch (err) {
      setUploads(prev => prev.map(u => u.id === queueItem.id
        ? { ...u, status: 'error', error: err?.message || 'Upload failed' }
        : u));
    }
  }, [token, reloadVideos]);

  function enqueueFiles(fileList) {
    if (!token || locked || !fileList?.length) return;
    const selected = Array.from(fileList).filter(f => VIDEO_EXT_RE.test(f.name) || f.type?.startsWith('video/'));
    if (selected.length === 0) {
      setError('Select MP4, MOV, MKV or WebM video files.');
      return;
    }
    setError('');
    const items = selected.map((file, idx) => {
      const id = 'vup_' + Date.now() + '_' + idx + '_' + Math.random().toString(36).slice(2, 6);
      fileMapRef.current.set(id, file);
      return {
        id,
        name: file.name,
        title: defaultTitleForFile(file, titlePrefix),
        permission,
        progress: 0,
        status: 'uploading',
        error: '',
        videoId: '',
      };
    });
    setUploads(prev => [...items, ...prev].slice(0, 12));
    if (inputRef.current) inputRef.current.value = '';
    for (const item of items) {
      const file = fileMapRef.current.get(item.id);
      if (file) void uploadSingle(item, file);
    }
  }

  function handleRetry(item) {
    const file = fileMapRef.current.get(item.id);
    if (!file || locked) return;
    void uploadSingle(item, file);
  }

  function handleAddToTimeline(videoDoc) {
    if (locked) return;
    const res = addVideoAssetClip(edl, videoDoc, { start: playhead });
    if (res.error) {
      setError(res.error);
      return;
    }
    setError('');
    onChange(res.edl);
    onSelect?.(res.clip.id);
  }

  function handleUnlinkUnused(assetId) {
    if (locked) return;
    const res = removeUnusedVideoAsset(edl, assetId);
    if (res.error) {
      setError(res.error);
      return;
    }
    setError('');
    onChange(res.edl);
  }

  const timelineAssetClipCounts = useMemo(() => {
    const counts = new Map();
    for (const track of edl?.tracks ?? []) {
      for (const item of track.items ?? []) {
        if (item.assetId) counts.set(item.assetId, (counts.get(item.assetId) ?? 0) + 1);
      }
    }
    return counts;
  }, [edl]);

  const edlVideoAssets = useMemo(
    () => (edl?.assets ?? []).filter(a => a.kind === 'video'),
    [edl],
  );

  const unusedSecondaryAssets = useMemo(
    () => edlVideoAssets.slice(1).filter(a => (timelineAssetClipCounts.get(a.id) ?? 0) === 0),
    [edlVideoAssets, timelineAssetClipCounts],
  );

  return (
    <section className="editor-media-library" aria-label="Video Media Library">
      <h3>Video Media Library</h3>
      <p style={{ fontSize: '0.85rem', margin: '0.25rem 0 0.5rem' }}>
        Import multiple local videos and add them sequentially to the timeline ({edlVideoAssets.length}/12 sources in project).
      </p>

      <div
        onDragOver={(e) => { if (!locked) { e.preventDefault(); setDropActive(true); } }}
        onDragLeave={() => setDropActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDropActive(false);
          if (!locked && e.dataTransfer?.files?.length) enqueueFiles(e.dataTransfer.files);
        }}
        style={{
          border: dropActive ? '2px dashed var(--accent, #3b82f6)' : '1px dashed var(--border, #666)',
          borderRadius: 6,
          padding: '0.65rem',
          marginBottom: '0.65rem',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
          <label>
            <span className="sr-only">Title prefix</span>
            <input
              type="text"
              placeholder="Optional title prefix"
              value={titlePrefix}
              maxLength={80}
              disabled={locked}
              onChange={e => setTitlePrefix(e.target.value)}
            />
          </label>
          <label>
            Permission{' '}
            <select value={permission} disabled={locked} onChange={e => setPermission(e.target.value)} aria-label="Import video permission">
              <option value="self-recorded">Self-recorded</option>
              <option value="licensed">Licensed</option>
              <option value="public-domain">Public domain</option>
            </select>
          </label>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept=".mp4,.mov,.mkv,.webm,video/mp4,video/quicktime,video/x-matroska,video/webm"
            aria-label="Import local videos"
            disabled={locked}
            onChange={e => enqueueFiles(e.target.files)}
            style={{ display: 'none' }}
          />
          <Button
            type="button"
            variant="primary"
            disabled={locked}
            onClick={() => inputRef.current?.click()}
          >
            Import Video
          </Button>
          <span style={{ fontSize: '0.8rem' }}>or drop video files here</span>
        </div>

        {uploads.length > 0 && (
          <ul aria-label="Video import progress" style={{ listStyle: 'none', padding: 0, margin: '0.5rem 0 0' }}>
            {uploads.map(item => (
              <li key={item.id} style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', fontSize: '0.82rem', marginTop: '0.25rem' }}>
                <strong>{item.title}</strong>
                <span>{item.status === 'uploading' ? `Uploading ${item.progress}%` : item.status}</span>
                {item.error && (
                  <>
                    <span role="alert">{item.error}</span>
                    <Button type="button" variant="secondary" disabled={locked} onClick={() => handleRetry(item)}>
                      Retry
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {error && <p role="alert">{error}</p>}

      {unusedSecondaryAssets.length > 0 && (
        <div style={{ marginBottom: '0.6rem', fontSize: '0.82rem' }}>
          <strong>Unused project video sources:</strong>
          <ul style={{ listStyle: 'none', padding: 0, margin: '0.25rem 0 0', display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
            {unusedSecondaryAssets.map(asset => (
              <li key={asset.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <span>{asset.name || asset.id}</span>
                <Button type="button" variant="secondary" disabled={locked} onClick={() => handleUnlinkUnused(asset.id)}>
                  Remove from project
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {loading && videos.length === 0 ? (
        <p role="status">Loading video library…</p>
      ) : videos.length === 0 ? (
        <p>No videos in library yet. Click Import Video to add source footage.</p>
      ) : (
        <ul aria-label="Owner video library" style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: '0.45rem' }}>
          {videos.map(video => {
            const ready = video.status === 'ready' && Number.isFinite(video.meta?.duration) && video.meta.duration > 0;
            const path = 'video:' + String(video._id);
            const matchedAsset = edlVideoAssets.find(a => a.path === path);
            const inTimelineCount = matchedAsset ? (timelineAssetClipCounts.get(matchedAsset.id) ?? 0) : 0;
            const dims = video.meta?.width && video.meta?.height ? `${video.meta.width}x${video.meta.height}` : '';
            return (
              <li
                key={video._id}
                draggable={ready && !locked}
                onDragStart={(e) => {
                  if (!ready || locked) { e.preventDefault(); return; }
                  e.dataTransfer.effectAllowed = 'copy';
                  e.dataTransfer.setData('application/x-clipforge-video', JSON.stringify(video));
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.6rem',
                  padding: '0.4rem',
                  border: '1px solid var(--border, rgba(128,128,128,0.28))',
                  borderRadius: 6,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <VideoThumb
                    token={token}
                    videoId={video._id}
                    hasThumbnail={Boolean(video.thumbPath || video.thumbnailPath)}
                    title={video.title}
                  />
                  <div>
                    <strong>{video.title}</strong>
                    <div style={{ fontSize: '0.8rem', opacity: 0.85 }}>
                      {ready ? `${Number(video.meta.duration).toFixed(2)}s` : video.status}
                      {dims ? ` · ${dims}` : ''}
                      {inTimelineCount > 0 ? ` · In timeline (${inTimelineCount})` : ''}
                      {Array.isArray(video.usage) && video.usage.length > 0 ? ` · Used in ${video.usage.length} edit(s)` : ''}
                    </div>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!ready || locked}
                  onClick={() => handleAddToTimeline(video)}
                >
                  Add to timeline
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
