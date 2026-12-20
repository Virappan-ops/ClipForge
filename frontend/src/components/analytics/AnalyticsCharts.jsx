export function TopShortsChart({ items }) {
  const maxViews = Math.max(1, ...items.map(item => item.snapshot?.views ?? 0));

  return (
    <div className="chart-list" role="list" aria-label="Top Shorts views">
      {items.map(({ id, title, snapshot }, index) => {
        const views = snapshot.views;
        const pct = Math.max(views > 0 ? 4 : 0, Math.round((views / maxViews) * 100));
        return (
          <div key={id} className="chart-row" role="listitem">
            <div className="chart-row-head">
              <strong>{index + 1}. {title}</strong>
              <span>{views.toLocaleString()} views · ACTUAL</span>
            </div>
            <div className="chart-track" aria-hidden="true">
              <div className="chart-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function PublishingFrequencyChart({ entries }) {
  const maxCount = Math.max(1, ...entries.map(([, count]) => count));

  return (
    <div className="chart-list" role="list" aria-label="Verified publications by date">
      {entries.map(([day, count]) => {
        const pct = Math.max(6, Math.round((count / maxCount) * 100));
        return (
          <div key={day} className="chart-row" role="listitem">
            <div className="chart-row-head">
              <strong>{day}</strong>
              <span>{count} {count === 1 ? 'publication' : 'publications'}</span>
            </div>
            <div className="chart-track" aria-hidden="true">
              <div className="chart-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}
