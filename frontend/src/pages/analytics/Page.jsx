import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { useSession } from '../../services/session.js';
import { useAnalytics } from '../../hooks/useAnalytics.js';
import { displayMetric, topShorts } from '../../services/analytics.js';
import { TopShortsChart, PublishingFrequencyChart } from '../../components/analytics/AnalyticsCharts.jsx';
import { Confirm, Reveal } from '../../components/ui/Controls.jsx';
import { Loading } from '../../components/ui/Feedback.jsx';
import { Icon } from '../../components/ui/Identity.jsx';
import { AnimatedCombobox } from '../../components/ui/Combobox.jsx';
import { Button } from '../../components/ui/Surfaces.jsx';
import { Empty } from '../../components/ui/StudioData.jsx';
import '../../styles/analytics.css';

const publisherDate = new Intl.DateTimeFormat(undefined, {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

export default function AnalyticsPage() {
  const token = useSession(state => state.token);
  const [params, setParams] = useSearchParams();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const id = params.get('channel') ?? '';
  const { accounts, report, action } = useAnalytics(token, id);

  const run = (type, target = id) => {
    action.mutate(
      { type, id: target },
      {
        onSuccess: result => {
          if (type === 'refresh' && result?.status === 'queued') {
            toast.success('Refresh queued.');
          } else if (type === 'deleteSnapshots') {
            toast.success('Local analytics snapshots deleted.');
          }
        },
      }
    );
  };

  const data = report.data;
  const connection = params.get('connection');
  const errorMessages = [accounts.error?.message, report.error?.message, action.error?.message].filter(Boolean);

  return (
    <main className="studio-page analytics-page" aria-label="Analytics">

      <header className="analytics-heading">
        <div>
          <h1>Analytics</h1>
          <p>YouTube Analytics snapshots (ACTUAL), comparable top Shorts, and verified publication counts.</p>
        </div>
        <nav className="analytics-nav" aria-label="Related pages">
          <Link to="/social-hub"><Icon name="social-hub" size={15} />Social Hub</Link>
          <Link to="/planner"><Icon name="planner" size={15} />Content Planner</Link>
        </nav>
      </header>

      {connection && (
        <p
          className="analytics-banner"
          data-tone={connection === 'connected' ? 'success' : 'error'}
          role="status"
        >
          <Icon name={connection === 'connected' ? 'check-circle' : 'alert'} size={17} />
          <span>
            {connection === 'connected'
              ? 'Analytics consent saved.'
              : 'Analytics consent was not saved.'}
          </span>
        </p>
      )}

      {!token ? (
        <Loading />
      ) : (
        <>
          <section className="analytics-toolbar" aria-label="Channel selection">
            <label className="analytics-channel-field">
              <span>YouTube channel</span>
              <AnimatedCombobox
                value={id}
                aria-label="YouTube channel"
                placeholder="Select a channel"
                searchPlaceholder="Search channels…"
                onValueChange={val => {
                  action.reset();
                  setParams({ channel: val });
                }}
                options={[
                  { value: '', label: 'Select a channel' },
                  ...(accounts.data?.accounts ?? []).map(account => ({
                    value: account.id,
                    label: account.displayName,
                  })),
                ]}
              />
            </label>

            {data && (
              <div className="analytics-toolbar-actions">
                <span className="studio-status" data-tone={data.channel.enabled ? 'success' : 'neutral'}>
                  <i />{data.channel.name} · {data.channel.enabled ? 'Analytics enabled' : 'Not enabled'}
                </span>

                {data.channel.enabled ? (
                  <Button
                    type="button"
                    variant="danger"
                    className="analytics-btn-danger"
                    disabled={action.isPending}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Icon name="trash" size={15} />
                    Delete local analytics
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="primary"
                    className="analytics-btn-primary"
                    disabled={action.isPending}
                    onClick={() => run('consent')}
                  >
                    <Icon name="check-circle" size={15} />
                    Enable Analytics
                  </Button>
                )}
              </div>
            )}
          </section>

          {accounts.isPending && <p role="status" className="analytics-meta-note">Loading channels…</p>}

          {accounts.isSuccess && !accounts.data.accounts.length && (
            <Empty icon="youtube" title="No YouTube channels connected">
              <p>Connect a YouTube channel in <Link to="/social-hub" style={{ color: 'var(--accent)', textDecoration: 'underline' }}>Social Hub</Link>.</p>
            </Empty>
          )}

          {accounts.isSuccess && accounts.data.accounts.length > 0 && !id && (
            <Empty icon="analytics" title="Select a YouTube channel">
              <p>Choose a connected channel above to view synchronized YouTube Analytics reports.</p>
            </Empty>
          )}

          {id && report.isPending && <Loading />}

          {action.isSuccess && action.data?.status === 'queued' && (
            <p className="analytics-banner" data-tone="success" role="status">
              <Icon name="check-circle" size={16} />
              <span>Refresh queued.</span>
            </p>
          )}

          {errorMessages.map((message, index) => (
            <p key={index} className="analytics-banner" data-tone="error" role="alert">
              <Icon name="alert" size={16} />
              <span>{message}</span>
            </p>
          ))}

          {data && (
            <Reveal key={id}>
              <div>
                {data.channel.enabled ? (
                  <Report
                    channelName={data.channel.name}
                    rows={data.rows}
                    busy={action.isPending}
                    refresh={post => run('refresh', post)}
                  />
                ) : (
                  <Empty icon="analytics" title={`Analytics not enabled for ${data.channel.name}`}>
                    <p>Grant read-only YouTube Analytics access to pull views, watch duration, retention percentage, and subscriber gains.</p>
                  </Empty>
                )}
              </div>
            </Reveal>
          )}
        </>
      )}

      <Confirm
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete local analytics?"
        description="Delete locally stored analytics and pause future pulls? Publishing stays connected."
        action="Delete local analytics"
        onConfirm={() => {
          setConfirmDelete(false);
          run('deleteSnapshots');
        }}
      />
    </main>
  );
}

function Report({ channelName, rows, busy, refresh }) {
  const groups = Map.groupBy(rows, row => row.category ?? 'Uncategorized');
  const dates = new Map();
  for (const { publishedAt } of rows) {
    if (publishedAt) {
      const day = publisherDate.format(new Date(publishedAt));
      dates.set(day, (dates.get(day) ?? 0) + 1);
    }
  }
  const top = topShorts(rows);
  const reports = rows
    .filter(row => row.snapshot?.availability === 'available')
    .sort((a, b) => new Date(b.snapshot.pulledAt) - new Date(a.snapshot.pulledAt));
  const latest = reports[0];
  const latestSnap = latest?.snapshot;

  return (
    <>
      {/* KPI strip */}
      <dl className="analytics-kpis" aria-label={`Overview metrics for ${channelName}`}>
        <div className="analytics-kpi">
          <dt><Icon name="analytics" size={14} />YouTube reports</dt>
          <dd>{reports.length}</dd>
          <small>Pacific reporting dates</small>
        </div>

        <div className="analytics-kpi">
          <dt>Latest views</dt>
          <dd className={Number.isFinite(latestSnap?.views) ? '' : 'is-unavailable'}>
            {displayMetric(latestSnap?.views)}
          </dd>
          <small>{latestSnap ? 'ACTUAL · YouTube' : 'No report yet'}</small>
        </div>

        <div className="analytics-kpi">
          <dt>Avg duration (s)</dt>
          <dd className={Number.isFinite(latestSnap?.avgViewDuration) ? '' : 'is-unavailable'}>
            {displayMetric(latestSnap?.avgViewDuration)}
          </dd>
          <small>{latestSnap ? 'ACTUAL · Latest report' : 'No report yet'}</small>
        </div>

        <div className="analytics-kpi">
          <dt>Avg viewed (%)</dt>
          <dd className={Number.isFinite(latestSnap?.avgViewPct) ? '' : 'is-unavailable'}>
            {displayMetric(latestSnap?.avgViewPct)}
          </dd>
          <small>{latestSnap ? 'ACTUAL · Latest report' : 'No report yet'}</small>
        </div>

        <div className="analytics-kpi">
          <dt>Subscribers gained</dt>
          <dd className={Number.isFinite(latestSnap?.subsGained) ? '' : 'is-unavailable'}>
            {displayMetric(latestSnap?.subsGained)}
          </dd>
          <small>{latestSnap ? 'ACTUAL · Latest report' : 'No report yet'}</small>
        </div>

        <div className="analytics-kpi">
          <dt>Viewed vs swiped</dt>
          <dd className="is-unavailable">Unavailable</dd>
          <small>Unavailable via API</small>
        </div>
      </dl>

      {/* Overview sync details */}
      <section className="analytics-panel" aria-label="Overview" style={{ marginBottom: '1.25rem' }}>
        <header>
          <div className="analytics-panel-title">
            <Icon name="clock" size={18} />
            <h2>Overview · {channelName}</h2>
          </div>
          <span className="studio-status" data-tone="neutral">
            {reports.length} Shorts with YouTube reports · Pacific reporting dates
          </span>
        </header>
        <div className="analytics-panel-body">
          {latest ? (
            <p className="analytics-meta-note">
              <Icon name="check-circle" size={15} />
              <span>
                Most recent report: <strong>{latest.title}</strong> · {displayMetric(latest.snapshot.views)} views · ACTUAL, YouTube · {latest.snapshot.startDate} – {latest.snapshot.endDate} Pacific
                {latest.snapshot.pulledAt && <> · Last synced {new Date(latest.snapshot.pulledAt).toLocaleString()}</>}
                {latest.snapshot.stale && ' · Stale'}
              </span>
            </p>
          ) : !rows.length ? (
            <Empty icon="shorts" title="No eligible YouTube videos recorded">
              <p>No eligible YouTube videos have been recorded for this channel.</p>
            </Empty>
          ) : (
            <p className="analytics-meta-note">No synchronized YouTube reports available yet.</p>
          )}
          <p className="analytics-meta-note">
            Viewed versus swiped away: Unavailable via API
          </p>
        </div>
      </section>

      {/* Top Shorts + Publishing Frequency */}
      <div className="analytics-grid">
        <section className="analytics-panel" aria-label="Top Shorts">
          <header>
            <div className="analytics-panel-title">
              <Icon name="shorts" size={18} />
              <h2>Top Shorts</h2>
            </div>
            {top.length > 0 && (
              <span className="studio-status" data-tone="success">ACTUAL</span>
            )}
          </header>
          <div className="analytics-panel-body">
            {top.length > 0 ? (
              <>
                <p className="analytics-meta-note">
                  {top[0].snapshot.startDate} – {top[0].snapshot.endDate} Pacific · Last returned day {top[0].snapshot.availableThrough}
                </p>
                <TopShortsChart items={top} />
              </>
            ) : (
              <Empty icon="shorts" title="No fresh, comparable reports yet">
                <p>Comparable Top Shorts ranking requires fresh reports sharing the same reporting window.</p>
              </Empty>
            )}
          </div>
        </section>

        <section className="analytics-panel" aria-label="Publishing frequency">
          <header>
            <div className="analytics-panel-title">
              <Icon name="planner" size={18} />
              <h2>Publishing frequency</h2>
            </div>
            <span className="studio-status" data-tone="neutral">Pacific time</span>
          </header>
          <div className="analytics-panel-body">
            <p className="analytics-meta-note">ClipForge publication counts · Pacific time</p>
            {dates.size > 0 ? (
              <PublishingFrequencyChart entries={[...dates]} />
            ) : (
              <Empty icon="planner" title="No verified public publications">
                <p>Verified public publications on this channel will appear here by Pacific date.</p>
              </Empty>
            )}
          </div>
        </section>
      </div>

      {/* Per-Short analytics by Moment category */}
      <section className="analytics-panel" aria-label="Per-Short analytics by Moment category">
        <header>
          <div className="analytics-panel-title">
            <Icon name="layers" size={18} />
            <h2>Per-Short analytics by Moment category</h2>
          </div>
          <span className="studio-status" data-tone="neutral">{rows.length} Shorts</span>
        </header>

        <div className="analytics-panel-body">
          {!rows.length ? (
            <Empty icon="analytics" title="No Shorts recorded for this channel" />
          ) : (
            <div className="category-stack">
              {[...groups].map(([category, shorts]) => (
                <section key={category}>
                  <div className="category-head" style={{ marginBottom: '.5rem' }}>
                    <h3>{category}</h3>
                    <span className="studio-status" data-tone="neutral">{shorts.length}</span>
                  </div>

                  <div className="analytics-table-wrap">
                    <table className="analytics-table">
                      <thead>
                        <tr>
                          {[
                            'Short',
                            'Views',
                            'Average duration (s)',
                            'Average viewed (%)',
                            'Subscribers gained',
                            'Report',
                            'Refresh',
                          ].map(label => (
                            <th key={label} scope="col">{label}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {shorts.map(({ id, title, snapshot, publication, refreshPending, error }) => (
                          <tr key={id}>
                            <th scope="row">{title}</th>
                            {['views', 'avgViewDuration', 'avgViewPct', 'subsGained'].map(metric => (
                              <td key={metric}>{displayMetric(snapshot?.[metric])}</td>
                            ))}
                            <td>
                              <div className="report-cell">
                                {snapshot ? (
                                  <>
                                    <strong>
                                      {snapshot.availability === 'available'
                                        ? 'ACTUAL · YouTube'
                                        : 'Report data unavailable'}
                                    </strong>
                                    <span>
                                      {snapshot.startDate} – {snapshot.endDate} Pacific
                                      {snapshot.availableThrough && ` · Last returned day ${snapshot.availableThrough}`}
                                    </span>
                                    <span>
                                      Pulled {new Date(snapshot.pulledAt).toLocaleString()}
                                      {snapshot.stale && ' · Stale'}
                                    </span>
                                  </>
                                ) : (
                                  <span>
                                    {publication === 'verified'
                                      ? 'Waiting for a report'
                                      : publication === 'private'
                                        ? 'Private upload'
                                        : 'Publication verification pending'}
                                  </span>
                                )}
                                {error && (
                                  <p role="status" style={{ color: 'var(--error)' }}>
                                    {error.replaceAll('_', ' ')}
                                  </p>
                                )}
                              </div>
                            </td>
                            <td>
                              {publication === 'verified' && (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  className="refresh-btn"
                                  disabled={busy || refreshPending}
                                  onClick={() => refresh(id)}
                                >
                                  <Icon name="refresh" size={14} />
                                  {refreshPending ? 'Refresh pending' : 'Refresh'}
                                </Button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
