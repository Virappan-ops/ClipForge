import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { useSession } from '../../services/session.js';
import PublishChecklist, { readChecklist } from '../../components/social/PublishChecklist.jsx';
import PlannerCalendar from '../../components/planner/PlannerCalendar.jsx';
import PostDetailsDialog, { isReconnectError, postErrorMessage } from '../../components/planner/PostDetailsDialog.jsx';
import { plannerDays, usePlanner } from '../../hooks/usePlanner.js';
import { postTimes } from '../../services/social.js';
import { Icon } from '../../components/ui/Identity.jsx';
import { Input } from '../../components/ui/Input.jsx';
import { AnimatedSelect } from '../../components/ui/Select.jsx';
import { AnimatedCombobox } from '../../components/ui/Combobox.jsx';
import { Button } from '../../components/ui/Surfaces.jsx';
import { Loading } from '../../components/ui/Feedback.jsx';
import { Empty, Status } from '../../components/ui/StudioData.jsx';
import { MediaFrame } from '../../components/ui/MediaFrame.jsx';
import { Reveal } from '../../components/ui/Controls.jsx';
import '../../styles/planner.css';

export function plannerUpload(fields, shortId) {
  const time = new Date(fields.get('uploadAt'));
  if (!Number.isFinite(+time)) return null;
  return {
    shortId,
    uploadAt: time.toISOString(),
    accountId: fields.get('account'),
    title: fields.get('title'),
    description: fields.get('description'),
    hashtags: [],
    checklist: readChecklist(fields),
    madeForKids: fields.get('madeForKids') === 'yes',
    synthetic: fields.has('synthetic'),
    paidPromotion: fields.has('paidPromotion'),
  };
}

function postTone(status) {
  if (['published', 'private_review', 'completed'].includes(status)) return 'success';
  if (['failed', 'error', 'rejected'].includes(status)) return 'error';
  return 'neutral';
}

export default function PlannerPage() {
  const token = useSession(state => state.token);
  return (
    <main className="studio-page planner-page" aria-label="Content Planner">
      <header className="planner-heading">
        <div>
          <h1>Content Planner</h1>
          <p>Schedule private YouTube uploads, review upcoming releases, and browse calendar history.</p>
        </div>
        <nav className="planner-nav-links" aria-label="Related pages">
          <Link to="/shorts"><Icon name="shorts" size={15} />Shorts Manager</Link>
          <Link to="/social-hub"><Icon name="social-hub" size={15} />Social Hub</Link>
        </nav>
      </header>
      {!token ? <Loading /> : <Planner token={token} />}
    </main>
  );
}

function Planner({ token }) {
  const [searchParams] = useSearchParams();
  const initialBatchIds = useMemo(
    () => (searchParams.get('shortIds') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 10),
    [searchParams],
  );
  const [anchor, setAnchor] = useState(() => new Date());
  const [mode, setMode] = useState('month');
  const [page, setPage] = useState(0);
  const [selection, select] = useState(null);
  const [activePost, setActivePost] = useState(null);
  const schedulePanelRef = useRef(null);
  const scheduleHeadingRef = useRef(null);
  const [batchOpen, setBatchOpen] = useState(initialBatchIds.length > 0);
  const [batchIds, setBatchIds] = useState(initialBatchIds);
  const [batchStartAt, setBatchStartAt] = useState(() => {
    const d = new Date(Date.now() + 3600_000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  });
  const [intervalMinutes, setIntervalMinutes] = useState('120');
  const [batchAccountId, setBatchAccountId] = useState('');
  const [batchTitles, setBatchTitles] = useState({});

  const days = plannerDays(anchor, mode);
  const { shorts, accounts, calendar, attribution, schedule, batchSchedule, updatePost, cancelPost } = usePlanner(
    token, days, page, selection?.short.id,
  );
  const rows = shorts.data?.shorts ?? [];
  const posts = calendar.data?.posts ?? [];
  const connectedAccounts = accounts.data?.accounts?.filter(account => account.status === 'connected') ?? [];
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const draftShorts = rows.filter(short => short.status === 'draft');
  const activeShorts = rows.filter(short => ['approved', 'rendering', 'ready'].includes(short.status));

  function choose(id, day) {
    const short = rows.find(row => row.id === id && row.status === 'ready');
    if (!short) return;
    schedule.reset();
    const date = day && [day.getFullYear(), day.getMonth() + 1, day.getDate()]
      .map(part => String(part).padStart(2, '0')).join('-');
    select({ short, time: date ? date + 'T09:00' : '' });
  }

  useEffect(() => {
    if (!selection || typeof window === 'undefined') return;
    const panel = schedulePanelRef.current;
    const heading = scheduleHeadingRef.current;
    const prefersReduced = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (panel && typeof panel.scrollIntoView === 'function') {
      panel.scrollIntoView({ behavior: prefersReduced ? 'auto' : 'smooth', block: 'start' });
    }
    if (heading && typeof heading.focus === 'function') {
      heading.focus({ preventScroll: true });
    }
  }, [selection]);

  function localNowValue() {
    const d = new Date(Date.now() + 60_000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function shift(direction) {
    setPage(0);
    setAnchor(
      mode === 'month'
        ? new Date(anchor.getFullYear(), anchor.getMonth() + direction, 1)
        : new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + 7 * direction)
    );
  }

  function goToday() {
    setPage(0);
    setAnchor(new Date());
  }

  const rangeLabel = mode === 'month'
    ? anchor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
    : days[0].toLocaleDateString() + ' – ' + days.at(-1).toLocaleDateString();

  const queryErrors = [shorts, accounts, calendar, attribution, schedule]
    .map(query => query.error)
    .filter(Boolean);

  return (
    <>
      {queryErrors.map((err, index) => (
        <p key={index} className="planner-banner" data-tone="error" role="alert" style={{ marginBottom: '1rem' }}>
          <Icon name="alert" size={16} />
          <span>{err.message}</span>
        </p>
      ))}

      <div className="planner-layout">
        {/* Main column: Calendar + Schedule Form + History */}
        <div className="planner-main">
          <section className="planner-panel" aria-label="Calendar">
            <header>
              <div className="calendar-range">
                <div className="planner-panel-title">
                  <Icon name="planner" size={18} />
                  <h2>{rangeLabel}</h2>
                </div>
                {timezone && <span className="calendar-tz">{timezone}</span>}
              </div>

              <div className="calendar-controls">
                <Button type="button" variant="secondary" className="calendar-btn" onClick={() => shift(-1)}>
                  <Icon name="arrow-left" size={14} />
                  Previous {mode}
                </Button>
                <Button type="button" variant="secondary" className="calendar-btn" onClick={goToday}>
                  Today
                </Button>
                <Button type="button" variant="secondary" className="calendar-btn" onClick={() => shift(1)}>
                  Next {mode}
                  <Icon name="arrow" size={14} />
                </Button>

                <Button type="button" variant="secondary" className="calendar-btn" onClick={() => setBatchOpen((v) => !v)}>
                  {batchOpen ? 'Hide batch scheduler' : 'Batch schedule Shorts'}
                </Button>

                <div className="calendar-mode" role="group" aria-label="Calendar view">
                  {['month', 'week'].map(value => (
                    <Button
                      type="button"
                      variant={mode === value ? 'primary' : 'ghost'}
                      key={value}
                      aria-pressed={mode === value}
                      onClick={() => { setMode(value); setPage(0); }}
                    >
                      {value === 'month' ? 'Month' : 'Week'}
                    </Button>
                  ))}
                </div>
              </div>
            </header>

            <div className="planner-panel-body">
              <PlannerCalendar
                days={days}
                posts={posts}
                anchorMonth={anchor.getMonth()}
                mode={mode}
                onDropShort={choose}
                onSelectPost={setActivePost}
              />
            </div>
          </section>

          {batchOpen && (
            <section className="planner-panel" aria-label="Batch schedule private uploads">
              <header>
                <div className="planner-panel-title">
                  <Icon name="layers" size={18} />
                  <h2>Batch schedule private YouTube uploads (up to 10 Shorts)</h2>
                </div>
                <Button type="button" variant="icon" aria-label="Close batch scheduler" onClick={() => setBatchOpen(false)}>
                  <Icon name="close" size={16} />
                </Button>
              </header>
              <div className="planner-panel-body">
                <form
                  className="planner-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const fd = new FormData(event.currentTarget);
                    const start = new Date(batchStartAt);
                    if (!Number.isFinite(+start)) {
                      toast.error('Enter a valid start date and time');
                      return;
                    }
                    const selectedRows = rows.filter((r) => r.status === 'ready' && batchIds.includes(r.id)).slice(0, 10);
                    if (!selectedRows.length) {
                      toast.error('Select at least one ready Short');
                      return;
                    }
                    batchSchedule.mutate(
                      {
                        accountId: batchAccountId,
                        startAt: start.toISOString(),
                        intervalMinutes: Number(intervalMinutes),
                        checklist: readChecklist(fd),
                        madeForKids: fd.get('madeForKids') === 'yes',
                        synthetic: fd.has('synthetic'),
                        paidPromotion: fd.has('paidPromotion'),
                        items: selectedRows.map((s) => ({
                          shortId: s.id,
                          title: (batchTitles[s.id] ?? s.title ?? 'Clip').slice(0, 100),
                          description: s.description || '',
                          hashtags: s.hashtags || [],
                        })),
                      },
                      {
                        onSuccess: ({ results }) => {
                          const okCount = results.filter((r) => r.ok).length;
                          const failCount = results.length - okCount;
                          if (failCount > 0) toast.warning(`${okCount} scheduled; ${failCount} skipped or conflicted.`);
                          else {
                            toast.success(`Scheduled ${okCount} private upload${okCount === 1 ? '' : 's'}.`);
                            setBatchIds([]);
                          }
                        },
                        onError: (err) => toast.error(err?.message || 'Batch schedule failed'),
                      },
                    );
                  }}
                >
                  <fieldset disabled={batchSchedule.isPending || !connectedAccounts.length}>
                    <div className="planner-form-row">
                      <label className="planner-field">
                        <span>YouTube channel</span>
                        <AnimatedCombobox
                          value={batchAccountId}
                          onValueChange={setBatchAccountId}
                          aria-label="Batch YouTube channel"
                          placeholder="Choose a channel"
                          options={[
                            { value: '', label: 'Choose a channel' },
                            ...connectedAccounts.map((a) => ({ value: a.id, label: a.displayName })),
                          ]}
                        />
                      </label>
                      <label className="planner-field">
                        <span>First private upload time</span>
                        <Input type="datetime-local" value={batchStartAt} onChange={(e) => setBatchStartAt(e.target.value)} required />
                      </label>
                      <label className="planner-field">
                        <span>Spacing between uploads</span>
                        <AnimatedSelect
                          aria-label="Interval between uploads"
                          value={intervalMinutes}
                          onValueChange={setIntervalMinutes}
                          options={[
                            { value: '30', label: 'Every 30 minutes' },
                            { value: '60', label: 'Every 1 hour' },
                            { value: '120', label: 'Every 2 hours' },
                            { value: '360', label: 'Every 6 hours' },
                            { value: '720', label: 'Every 12 hours' },
                            { value: '1440', label: 'Every 24 hours' },
                          ]}
                        />
                      </label>
                    </div>

                    <div className="grid gap-2 text-sm">
                      <strong>Ready Shorts ({batchIds.length} selected)</strong>
                      <div className="grid max-h-48 gap-1 overflow-y-auto rounded border p-2" style={{ borderColor: 'var(--border)' }}>
                        {rows.filter((r) => r.status === 'ready').map((s, idx) => {
                          const checked = batchIds.includes(s.id);
                          const orderIdx = checked ? batchIds.indexOf(s.id) : idx;
                          const slotMs = Number.isFinite(+new Date(batchStartAt))
                            ? +new Date(batchStartAt) + orderIdx * Number(intervalMinutes) * 60_000
                            : null;
                          return (
                            <div key={s.id} className="flex flex-wrap items-center gap-2">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => setBatchIds((prev) =>
                                  prev.includes(s.id) ? prev.filter((id) => id !== s.id) : [...prev, s.id].slice(0, 10))}
                              />
                              <Input
                                value={batchTitles[s.id] ?? s.title}
                                onChange={(e) => setBatchTitles((prev) => ({ ...prev, [s.id]: e.target.value }))}
                                maxLength={100}
                                style={{ flex: '1 1 200px' }}
                                aria-label={`Title for ${s.title}`}
                              />
                              {checked && slotMs && (
                                <small style={{ color: 'var(--muted)' }}>
                                  Private slot: {new Date(slotMs).toLocaleString()}
                                </small>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    <label className="planner-field">
                      <span>Made for kids</span>
                      <AnimatedSelect
                        name="madeForKids"
                        required
                        defaultValue=""
                        placeholder="Choose audience"
                        aria-label="Batch made for kids"
                        options={[
                          { value: '', label: 'Choose audience' },
                          { value: 'yes', label: 'Yes' },
                          { value: 'no', label: 'No' },
                        ]}
                      />
                    </label>
                    <label className="planner-check"><input type="checkbox" name="synthetic" /><span>Contains altered or synthetic content requiring disclosure</span></label>
                    <label className="planner-check"><input type="checkbox" name="paidPromotion" /><span>Contains paid promotion</span></label>
                    <PublishChecklist />
                    <Button type="submit" variant="primary" disabled={!batchAccountId || batchIds.length === 0 || batchSchedule.isPending}>
                      <Icon name="planner" size={15} />
                      {batchSchedule.isPending ? 'Scheduling batch…' : `Schedule ${batchIds.length} private upload${batchIds.length === 1 ? '' : 's'}`}
                    </Button>
                  </fieldset>
                </form>
              </div>
            </section>
          )}

          {selection && (
            <Reveal key={selection.short.id + selection.time}>
              <section ref={schedulePanelRef} className="planner-panel" aria-label="Schedule private upload">
                <header>
                  <div className="planner-panel-title">
                    <Icon name="clock" size={18} />
                    <h2 ref={scheduleHeadingRef} tabIndex={-1} title={selection.short.title}>
                      Schedule · {selection.short.title}
                    </h2>
                  </div>
                  <Button
                    type="button"
                    variant="icon"
                    aria-label="Close schedule form"
                    onClick={() => select(null)}
                  >
                    <Icon name="close" size={16} />
                  </Button>
                </header>

                <div className="planner-panel-body">
                  <p className="planner-banner">
                    <span className="planner-banner-copy">
                      <Icon name="check-circle" size={16} />
                      <span>
                        Source attribution: {attribution.data?.attribution || (attribution.isPending ? 'Checking…' : 'None recorded')}
                      </span>
                    </span>
                  </p>

                  <form
                    className="planner-form"
                    onSubmit={event => {
                      event.preventDefault();
                      const payload = plannerUpload(new FormData(event.currentTarget), selection.short.id);
                      if (!payload) {
                        toast.error('Choose a valid upload date and time.');
                        return;
                      }
                      if (new Date(payload.uploadAt).getTime() <= Date.now()) {
                        toast.error('Upload time must be in the future.');
                        return;
                      }
                      schedule.mutate(payload, {
                        onSuccess: () => toast.success('Private upload scheduled'),
                      });
                    }}
                  >
                    <fieldset disabled={!attribution.data || schedule.isPending}>
                      <div className="planner-form-row">
                        <label className="planner-field">
                          <span>Private upload time (local time)</span>
                          <Input name="uploadAt" type="datetime-local" min={localNowValue()} defaultValue={selection.time} required />
                        </label>

                        <label className="planner-field">
                          <span>YouTube channel</span>
                          <AnimatedCombobox
                            name="account"
                            required
                            defaultValue=""
                            aria-label="YouTube channel"
                            placeholder="Choose a channel"
                            searchPlaceholder="Search channels…"
                            options={[
                              { value: '', label: 'Choose a channel' },
                              ...connectedAccounts.map(account => ({
                                value: account.id,
                                label: account.displayName,
                              })),
                            ]}
                          />
                        </label>
                      </div>

                      <div className="planner-form-row">
                        <label className="planner-field">
                          <span>Title</span>
                          <Input name="title" defaultValue={selection.short.title} required maxLength={100} />
                        </label>

                        <label className="planner-field">
                          <span>Made for kids</span>
                          <AnimatedSelect
                            name="madeForKids"
                            required
                            defaultValue=""
                            placeholder="Choose audience"
                            aria-label="Made for kids"
                            options={[
                              { value: '', label: 'Choose audience' },
                              { value: 'yes', label: 'Yes' },
                              { value: 'no', label: 'No' },
                            ]}
                          />
                        </label>
                      </div>

                      <label className="planner-field">
                        <span>Description</span>
                        <textarea name="description" defaultValue={selection.short.description || ''} maxLength={5000} />
                      </label>

                      <label className="planner-check">
                        <input type="checkbox" name="synthetic" />
                        <span>Contains altered or synthetic content requiring disclosure</span>
                      </label>

                      <label className="planner-check">
                        <input type="checkbox" name="paidPromotion" />
                        <span>Contains paid promotion</span>
                      </label>

                      <PublishChecklist />

                      <div>
                        <Button type="submit" variant="primary" className="planner-submit">
                          <Icon name="planner" size={15} />
                          Confirm private upload schedule
                        </Button>
                      </div>
                    </fieldset>

                    {schedule.isSuccess && (
                      <p className="planner-banner" data-tone="success" role="status" style={{ marginTop: '.75rem' }}>
                        <Icon name="check-circle" size={16} />
                        <span>
                          Private upload scheduled for {new Date(schedule.data.post.uploadAt).toLocaleString()}.
                        </span>
                      </p>
                    )}
                  </form>
                </div>
              </section>
            </Reveal>
          )}

          {/* Scheduling history */}
          <section className="planner-panel" aria-label="Scheduling history">
            <header>
              <div className="planner-panel-title">
                <Icon name="layers" size={18} />
                <h2>Scheduling history for this calendar range</h2>
              </div>
              {posts.length > 0 && <span className="studio-status" data-tone="neutral">{posts.length}</span>}
            </header>

            <div className="planner-panel-body">
              {calendar.isPending && <p role="status" style={{ color: 'var(--muted)', fontSize: '.88rem' }}>Loading schedule…</p>}

              {calendar.isSuccess && !posts.length && (
                <Empty icon="planner" title="No scheduled Posts in this range">
                  <p>Drag a ready Short onto a calendar day or click Schedule to plan a private YouTube upload.</p>
                </Empty>
              )}

              {posts.length > 0 && (
                <div className="history-list">
                  {posts.map(post => (
                    <article key={post.id} className="history-card">
                      {post.shortId && (
                        <div className="planner-short-thumb">
                          <MediaFrame kind="short" id={post.shortId} enabled />
                        </div>
                      )}

                      <div className="history-body">
                        <div className="history-head">
                          <h3>{post.title}</h3>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '.45rem' }}>
                            <span className="studio-status" data-tone={postTone(post.status)}>
                              <i />{post.status.replaceAll('_', ' ')}
                            </span>
                            <Button
                              type="button"
                              variant="secondary"
                              className="calendar-btn"
                              onClick={() => setActivePost(post)}
                            >
                              Details
                            </Button>
                          </div>
                        </div>

                        <div className="history-times">
                          {postTimes(post).map(({ label, time }) => (
                            <p key={label}>
                              <Icon name={label === 'Private upload time' ? 'clock' : 'planner'} size={13} />
                              <span>{label}:</span>
                              <time dateTime={time}>{new Date(time).toLocaleString()}</time>
                            </p>
                          ))}
                        </div>

                        {post.attribution && (
                          <p style={{ fontSize: '.78rem', color: 'var(--muted)' }}>{post.attribution}</p>
                        )}

                        {post.error && (
                          <div className="planner-banner" data-tone={isReconnectError(post.error) ? 'warning' : 'error'} role="alert">
                            <span className="planner-banner-copy">
                              <Icon name="alert" size={14} />
                              <span>{postErrorMessage(post.error)}</span>
                            </span>
                            {isReconnectError(post.error) && (
                              <Link to="/social-hub" className="cf-button primary">Reconnect YouTube</Link>
                            )}
                          </div>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              )}

              {(page > 0 || calendar.data?.hasMore) && (
                <div className="history-pager">
                  {page > 0 && (
                    <Button type="button" variant="secondary" className="calendar-btn" onClick={() => setPage(page - 1)}>
                      Previous history page
                    </Button>
                  )}
                  {calendar.data?.hasMore && (
                    <Button type="button" variant="secondary" className="calendar-btn" onClick={() => setPage(page + 1)}>
                      Next history page
                    </Button>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Right Rail: Approved/Ready Shorts + Drafts */}
        <aside className="planner-rail">
          <section className="planner-panel" aria-label="Approved and ready Shorts">
            <header>
              <div className="planner-panel-title">
                <Icon name="shorts" size={18} />
                <h2>Approved and ready Shorts</h2>
              </div>
              {activeShorts.length > 0 && (
                <span className="studio-status" data-tone="neutral">{activeShorts.length}</span>
              )}
            </header>

            <div className="planner-panel-body">
              {shorts.isPending ? (
                <p role="status" style={{ color: 'var(--muted)', fontSize: '.86rem' }}>Loading Shorts…</p>
              ) : activeShorts.length === 0 ? (
                <Empty icon="shorts" title="No approved or ready Shorts">
                  <Link to="/shorts" style={{ color: 'var(--accent)', textDecoration: 'underline' }}>
                    Review Shorts in Shorts Manager
                  </Link>
                </Empty>
              ) : (
                <div className="planner-short-list">
                  {activeShorts.map(short => (
                    <div
                      key={short.id}
                      className="planner-short-item"
                      draggable={short.status === 'ready'}
                      onDragStart={event => event.dataTransfer.setData('text/plain', short.id)}
                    >
                      <div className="planner-short-thumb">
                        <MediaFrame kind="short" id={short.id} enabled={short.status === 'ready'} />
                      </div>
                      <div className="planner-short-meta">
                        <strong title={short.title}>{short.title}</strong>
                        <Status value={short.status} />
                      </div>
                      {short.status === 'ready' && (
                        <Button
                          type="button"
                          variant="primary"
                          className="planner-short-action"
                          aria-label={`Schedule ${short.title}`}
                          onClick={() => choose(short.id)}
                        >
                          Schedule
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className="planner-panel" aria-label="Drafts">
            <header>
              <div className="planner-panel-title">
                <Icon name="editor" size={18} />
                <h2>Drafts</h2>
              </div>
              {draftShorts.length > 0 && (
                <span className="studio-status" data-tone="neutral">{draftShorts.length}</span>
              )}
            </header>

            <div className="planner-panel-body">
              {shorts.isPending ? (
                <p role="status" style={{ color: 'var(--muted)', fontSize: '.86rem' }}>Loading drafts…</p>
              ) : draftShorts.length === 0 ? (
                <Empty icon="editor" title="No draft Shorts">
                  <p>Drafts appear here before approval and rendering.</p>
                </Empty>
              ) : (
                <div className="planner-short-list">
                  {draftShorts.map(short => (
                    <div key={short.id} className="planner-short-item">
                      <div className="planner-short-thumb">
                        <MediaFrame
                          kind={short.videoId ? 'video' : 'short'}
                          id={short.videoId || short.id}
                          enabled={Boolean(short.videoId)}
                        />
                      </div>
                      <div className="planner-short-meta">
                        <strong title={short.title}>{short.title}</strong>
                        <Status value={short.status} />
                      </div>
                      {short.id && (
                        <Link
                          to={`/shorts?shortId=${encodeURIComponent(short.id)}`}
                          className="calendar-btn"
                        >
                          Customize
                        </Link>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </aside>
      </div>

      <PostDetailsDialog
        key={activePost?.id || 'none'}
        post={activePost}
        timezone={timezone}
        onClose={() => setActivePost(null)}
        onReschedule={updatePost.mutate}
        onCancelUpload={cancelPost.mutate}
        mutating={updatePost.isPending || cancelPost.isPending}
      />
    </>
  );
}
