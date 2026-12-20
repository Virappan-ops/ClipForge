import { useCallback, useEffect, useRef, useState } from 'react';
import '../../styles/player.css';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const IDLE_HIDE_MS = 2500;

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const rem = total % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export default function ClipForgePlayer({
  src,
  ariaLabel = 'Video player',
  aspect = '16/9',
  playerRef = null,
  onTimeUpdate,
  onSeeked,
  onLoadedMetadata,
  onError,
  className = '',
}) {
  const containerRef = useRef(null);
  const internalRef = useRef(null);
  const hideTimerRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(Boolean(src));
  const [failed, setFailed] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);

  const attachRef = useCallback((el) => {
    internalRef.current = el;
    if (typeof playerRef === 'function') playerRef(el);
    else if (playerRef && typeof playerRef === 'object') playerRef.current = el;
  }, [playerRef]);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const revealControls = useCallback((scheduleHide = true) => {
    setControlsVisible(true);
    clearHideTimer();
    if (scheduleHide && typeof window !== 'undefined' && isFullscreen && playing) {
      hideTimerRef.current = window.setTimeout(() => {
        setControlsVisible(false);
      }, IDLE_HIDE_MS);
    }
  }, [clearHideTimer, isFullscreen, playing]);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onFsChange = () => {
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      const active = Boolean(fsEl && fsEl === containerRef.current);
      setIsFullscreen(active);
      setControlsVisible(true);
      clearHideTimer();
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
      clearHideTimer();
    };
  }, [clearHideTimer]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    clearHideTimer();
    if (!isFullscreen || !playing) {
      return undefined;
    }
    hideTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false);
    }, IDLE_HIDE_MS);
    return clearHideTimer;
  }, [isFullscreen, playing, clearHideTimer]);

  const togglePlay = useCallback(() => {
    const v = internalRef.current;
    if (!v || failed) return;
    if (v.paused || v.ended) {
      const p = v.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } else {
      v.pause();
    }
  }, [failed]);

  const seekBy = useCallback((delta) => {
    const v = internalRef.current;
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return;
    v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + delta));
    setCurrentTime(v.currentTime);
  }, []);

  const toggleMute = useCallback(() => {
    const v = internalRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el || typeof document === 'undefined') return;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl === el) {
      if (typeof document.exitFullscreen === 'function') {
        document.exitFullscreen().catch(() => {});
      } else if (typeof document.webkitExitFullscreen === 'function') {
        document.webkitExitFullscreen();
      }
    } else if (typeof el.requestFullscreen === 'function') {
      el.requestFullscreen().catch(() => {});
    } else if (typeof el.webkitRequestFullscreen === 'function') {
      el.webkitRequestFullscreen();
    }
  }, []);

  const handleKeyDown = (event) => {
    revealControls(true);
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (event.key === ' ' || event.key.toLowerCase() === 'k') {
      event.preventDefault();
      togglePlay();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      seekBy(-5);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      seekBy(5);
    } else if (event.key.toLowerCase() === 'm') {
      event.preventDefault();
      toggleMute();
    } else if (event.key.toLowerCase() === 'f') {
      event.preventDefault();
      toggleFullscreen();
    }
  };

  const seekPct = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;
  const volPct = muted ? 0 : Math.round(volume * 100);
  const controlsHidden = isFullscreen && playing && !controlsVisible;

  return (
    <div
      ref={containerRef}
      className={`cf-player ${className}`.trim()}
      data-fullscreen={isFullscreen ? 'true' : undefined}
      data-controls-hidden={controlsHidden ? 'true' : undefined}
      tabIndex={0}
      role="region"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      onPointerMove={() => revealControls(true)}
      onPointerDown={() => revealControls(true)}
      onTouchStart={() => revealControls(true)}
      onFocus={() => revealControls(true)}
    >
      <div className="cf-player-frame" data-aspect={aspect}>
        <video
          ref={attachRef}
          src={src}
          aria-label={ariaLabel}
          playsInline
          preload="metadata"
          controlsList="nodownload"
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          onPlay={() => setPlaying(true)}
          onPause={() => {
            setPlaying(false);
            revealControls(false);
          }}
          onEnded={() => {
            setPlaying(false);
            revealControls(false);
          }}
          onWaiting={() => setLoading(true)}
          onCanPlay={() => setLoading(false)}
          onLoadedMetadata={(e) => {
            setLoading(false);
            setFailed(false);
            setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0);
            onLoadedMetadata?.(e);
          }}
          onTimeUpdate={(e) => {
            setCurrentTime(e.currentTarget.currentTime);
            onTimeUpdate?.(e);
          }}
          onSeeked={(e) => {
            setCurrentTime(e.currentTarget.currentTime);
            onSeeked?.(e);
          }}
          onError={(e) => {
            setLoading(false);
            setFailed(true);
            setPlaying(false);
            revealControls(false);
            onError?.(e);
          }}
        />

        {!playing && !loading && !failed && src && (
          <button
            type="button"
            className="cf-player-center-play"
            onClick={togglePlay}
            aria-label="Play video"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14Z" />
            </svg>
          </button>
        )}

        {loading && !failed && (
          <div className="cf-player-overlay" role="status">
            <span>Loading video…</span>
          </div>
        )}

        {failed && (
          <div className="cf-player-overlay" data-interactive="true" role="alert">
            <span>Playback failed for this video source.</span>
          </div>
        )}
      </div>

      <div className="cf-player-controls">
        <div className="cf-player-seek">
          <input
            type="range"
            min="0"
            max={duration > 0 ? duration : 0}
            step="0.05"
            value={Math.min(currentTime, duration || 0)}
            disabled={duration <= 0 || failed}
            aria-label="Seek timeline"
            style={{ '--cf-seek-pct': `${seekPct}%` }}
            onChange={(e) => {
              revealControls(true);
              const next = Number(e.currentTarget.value);
              const v = internalRef.current;
              if (v && Number.isFinite(next)) {
                v.currentTime = next;
                setCurrentTime(next);
              }
            }}
          />
        </div>

        <div className="cf-player-row">
          <button
            type="button"
            className="cf-player-btn"
            onClick={togglePlay}
            disabled={failed}
            aria-label={playing ? 'Pause' : 'Play'}
          >
            {playing ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="5" width="4" height="14" rx="1" />
                <rect x="14" y="5" width="4" height="14" rx="1" />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14Z" />
              </svg>
            )}
          </button>

          <span className="cf-player-time">
            {formatTime(currentTime)} / {formatTime(duration)}
          </span>

          <span className="cf-player-spacer" />

          <div className="cf-player-volume">
            <button
              type="button"
              className="cf-player-btn"
              onClick={toggleMute}
              aria-label={muted || volume === 0 ? 'Unmute' : 'Mute'}
            >
              {muted || volume === 0 ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M11 5 6 9H2v6h4l5 4V5Z" />
                  <line x1="22" y1="9" x2="16" y2="15" />
                  <line x1="16" y1="9" x2="22" y2="15" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M11 5 6 9H2v6h4l5 4V5Z" />
                  <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                </svg>
              )}
            </button>
            <input
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={muted ? 0 : volume}
              aria-label="Volume"
              style={{ '--cf-vol-pct': `${volPct}%` }}
              onChange={(e) => {
                revealControls(true);
                const next = Number(e.currentTarget.value);
                const v = internalRef.current;
                setVolume(next);
                setMuted(next === 0);
                if (v) {
                  v.volume = next;
                  v.muted = next === 0;
                }
              }}
            />
          </div>

          <select
            className="cf-player-speed"
            aria-label="Playback speed"
            value={rate}
            onChange={(e) => {
              revealControls(true);
              const next = Number(e.currentTarget.value);
              setRate(next);
              if (internalRef.current) internalRef.current.playbackRate = next;
            }}
          >
            {SPEEDS.map((s) => (
              <option key={s} value={s}>{s}×</option>
            ))}
          </select>

          <button
            type="button"
            className="cf-player-btn"
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {isFullscreen ? (
                <>
                  <path d="M8 3v3a2 2 0 0 1-2 2H3" />
                  <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
                  <path d="M3 16h3a2 2 0 0 1 2 2v3" />
                  <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
                </>
              ) : (
                <>
                  <path d="M3 8V5a2 2 0 0 1 2-2h3" />
                  <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
                  <path d="M3 16v3a2 2 0 0 0 2 2h3" />
                  <path d="M21 16v3a2 2 0 0 1-2 2h-3" />
                </>
              )}
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
