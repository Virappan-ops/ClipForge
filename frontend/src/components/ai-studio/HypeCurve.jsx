import { useEffect, useRef } from 'react';
import Panel from './Panel.jsx';

export default function HypeCurve({ series, duration, loading, error, retry, waiting }) {
  const chart = useRef(null);
  useEffect(() => {
    if (!series?.length || !chart.current) return;
    const canvas = chart.current;
    const context = canvas.getContext('2d');
    if (!context) return;
    const { width, height } = canvas;
    const tokens = getComputedStyle(canvas);
    context.clearRect(0, 0, width, height);
    context.strokeStyle = tokens.getPropertyValue('--focus').trim();
    context.lineWidth = 2;
    context.beginPath();
    series.forEach((value, i) => {
      const time = (i + Math.min(i + 1, duration)) / 2;
      const x = 2 + (width - 4) * time / duration;
      const y = 2 + (height - 4) * (1 - value);
      if (i === 0) context.moveTo(2, y);
      context.lineTo(x, y);
      if (i === series.length - 1) context.lineTo(width - 2, y);
    });
    context.stroke();
  }, [series, duration]);
  return <Panel title="Hype curve" loading={loading} error={error} retry={retry}
    empty={!series?.length && (waiting ? 'Waiting for signals.' : 'No hype curve available.')}>
    {series?.length > 0 && <figure className="mt-3">
      <canvas ref={chart} role="img" aria-label="Normalized hype over time" width={720} height={144}
        className="w-full rounded border" />
      <figcaption>0 to {duration.toFixed(1)} seconds · {series.length} samples · scale 0 to 1</figcaption>
    </figure>}
  </Panel>;
}
