import { useEffect, useRef, useState } from 'react';
import { motion, useInView, useReducedMotion } from 'motion/react';

const CLIPS = [
  { id: 'c1', time: '00:14 – 00:46', caption: 'Opening drift', cropX: '28%', delay: 0.0 },
  { id: 'c2', time: '01:22 – 01:58', caption: 'Canyon apex', cropX: '52%', delay: 0.14 },
  { id: 'c3', time: '03:05 – 03:39', caption: 'Finish run', cropX: '72%', delay: 0.28 },
];

const BEAT_MS = [1100, 1200, 1000, 900, 1300, 1500];

export default function FilmstripTransform({ compact = false, title = '16:9 → 9:16' }) {
  const rootRef = useRef(null);
  const prefersReduced = useReducedMotion();
  const inView = useInView(rootRef, { amount: 0.2 });
  const [userPaused, setUserPaused] = useState(false);
  const [tabHidden, setTabHidden] = useState(false);
  const [phase, setPhase] = useState(0);
  const [cycle, setCycle] = useState(0);
  const [tilt, setTilt] = useState({ rx: 0, ry: 0 });

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onVisibility = () => setTabHidden(document.hidden);
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const effectivePhase = prefersReduced ? 5 : phase;
  const running = !prefersReduced && !userPaused && !tabHidden && inView;

  useEffect(() => {
    if (!running) return undefined;
    const wait = BEAT_MS[phase] ?? 1200;
    const timer = window.setTimeout(() => {
      if (phase >= 5) {
        setPhase(0);
        setCycle((c) => c + 1);
      } else {
        setPhase((p) => p + 1);
      }
    }, wait);
    return () => window.clearTimeout(timer);
  }, [running, phase, cycle]);

  function handleReplay() {
    setPhase(0);
    setCycle((c) => c + 1);
    setUserPaused(false);
  }

  function handlePointerMove(event) {
    if (compact || prefersReduced || !rootRef.current) return;
    const rect = rootRef.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (event.clientX - rect.left) / rect.width - 0.5;
    const y = (event.clientY - rect.top) / rect.height - 0.5;
    setTilt({ rx: Number((-y * 6).toFixed(2)), ry: Number((x * 6).toFixed(2)) });
  }

  function handlePointerLeave() {
    if (tilt.rx !== 0 || tilt.ry !== 0) setTilt({ rx: 0, ry: 0 });
  }

  const scanning = effectivePhase === 1;
  const detected = effectivePhase >= 2;
  const detached = effectivePhase >= 3;
  const morphed = effectivePhase >= 4;
  const captioned = effectivePhase >= 5;

  const statusText = prefersReduced
    ? 'Resolved preview'
    : effectivePhase === 0
      ? 'Long 16:9 source'
      : effectivePhase === 1
        ? 'Scanning timeline'
        : effectivePhase === 2
          ? 'Highlights marked'
          : effectivePhase === 3
            ? 'Detaching clips'
            : effectivePhase === 4
              ? 'Reframing to 9:16'
              : 'Ready vertical Shorts';

  return (
    <figure
      ref={rootRef}
      className={compact ? 'ft-stage ft-compact' : 'ft-stage'}
      aria-label="Illustrative 16:9 landscape to 9:16 Shorts transformation preview"
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      style={!compact && !prefersReduced ? {
        transform: `perspective(1200px) rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg)`,
        transition: tilt.rx === 0 && tilt.ry === 0 ? 'transform 0.35s ease' : 'transform 0.08s linear',
      } : undefined}
    >
      <div className="ft-head">
        <span className="ft-badge">Illustrative preview · {title}</span>
        <span className="ft-phase" role="status">{statusText}</span>
      </div>

      <div className="ft-viewport">
        <motion.div
          className="ft-strip"
          initial={false}
          animate={{
            rotateX: detached ? 16 : 6,
            rotateY: detached ? -4 : -2,
            y: morphed ? -68 : 0,
            scale: morphed ? 0.84 : 1,
            opacity: morphed ? 0.36 : 1,
          }}
          transition={{ duration: prefersReduced ? 0 : 0.65, ease: [0.22, 1, 0.36, 1] }}
        >
          <img
            src="/desert-run.webp"
            alt="Original driving illustration transforming into three vertical Shorts"
            draggable="false"
          />
          <svg className="ft-sprockets" viewBox="0 0 600 24" preserveAspectRatio="none" aria-hidden="true">
            {Array.from({ length: 16 }).map((_, idx) => (
              <rect key={idx} x={8 + idx * 37} y={6} width={18} height={12} rx={2} />
            ))}
          </svg>

          {scanning && (
            <motion.div
              key={`scan-${cycle}`}
              className="ft-scan-beam"
              initial={{ left: '0%' }}
              animate={{ left: '96%' }}
              transition={{ duration: 1.15, ease: 'easeInOut' }}
              aria-hidden="true"
            />
          )}

          {detected && (
            <div className="ft-markers" aria-hidden="true">
              {CLIPS.map((clip, i) => (
                <motion.span
                  key={clip.id}
                  className="ft-marker"
                  style={{ left: `${14 + i * 28}%` }}
                  initial={{ scaleY: 0.4, opacity: 0 }}
                  animate={{ scaleY: 1, opacity: 1 }}
                  transition={{ duration: prefersReduced ? 0 : 0.35, delay: prefersReduced ? 0 : clip.delay }}
                >
                  <b>{clip.time.split(' ')[0]}</b>
                </motion.span>
              ))}
            </div>
          )}
        </motion.div>

        <div className="ft-cards" aria-hidden="true">
          {CLIPS.map((clip, idx) => (
            <motion.div
              key={clip.id}
              className="ft-short-card"
              initial={false}
              animate={{
                opacity: detached ? 1 : 0,
                y: morphed ? (idx === 1 ? -6 : 6) : detached ? 16 : 36,
                scale: morphed ? (idx === 1 ? 1.04 : 0.96) : 0.72,
                rotateZ: morphed ? (idx - 1) * 3 : 0,
              }}
              transition={{
                duration: prefersReduced ? 0 : 0.6,
                delay: prefersReduced ? 0 : clip.delay,
                ease: [0.22, 1, 0.36, 1],
              }}
            >
              <img
                src="/desert-run.webp"
                alt=""
                style={{ objectPosition: `${clip.cropX} 50%` }}
                draggable="false"
              />
              <span className="ft-card-time">{clip.time}</span>
              <motion.span
                className="ft-card-caption"
                initial={false}
                animate={{ opacity: captioned ? 1 : 0, y: captioned ? 0 : 6 }}
                transition={{ duration: prefersReduced ? 0 : 0.35, delay: prefersReduced ? 0 : clip.delay }}
              >
                {clip.caption}
              </motion.span>
            </motion.div>
          ))}
        </div>
      </div>

      <figcaption className="ft-foot">
        <span className="ft-steps" aria-hidden="true">
          {[0, 1, 2, 3, 4, 5].map((dot) => (
            <i key={dot} data-active={effectivePhase >= dot} />
          ))}
        </span>
        {!prefersReduced && (
          <div className="ft-controls">
            <button
              type="button"
              onClick={() => setUserPaused((p) => !p)}
              aria-label={userPaused ? 'Play preview animation' : 'Pause preview animation'}
            >
              {userPaused ? 'Play' : 'Pause'}
            </button>
            <button type="button" onClick={handleReplay} aria-label="Replay preview animation">
              Replay
            </button>
          </div>
        )}
      </figcaption>
    </figure>
  );
}
