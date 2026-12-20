import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useSession } from '../../services/session.js';
import { socialApi } from '../../services/social.js';
import { brandApi } from '../../services/brand.js';
import { listVideos } from '../../services/videos.js';
import { groupShortsBySource, useShorts } from '../../hooks/useShorts.js';
import ShortCard from '../../components/shorts/ShortCard.jsx';
import ShortCustomizeDialog from '../../components/shorts/ShortCustomizeDialog.jsx';
import { Empty, RequestError } from '../../components/ui/StudioData.jsx';
import { Icon } from '../../components/ui/Identity.jsx';
import { Input } from '../../components/ui/Input.jsx';
import { AnimatedSelect } from '../../components/ui/Select.jsx';
import { Button } from '../../components/ui/Surfaces.jsx';
import { Loading } from '../../components/ui/Feedback.jsx';
import '../../styles/discovery.css';

export default function ShortsPage() {
  const token = useSession((s) => s.token);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const filterVideoId = searchParams.get('videoId') || '';
  const filterBatchId = searchParams.get('batchId') || '';
  const initialShortId = searchParams.get('shortId') || '';
  const initialStatus = searchParams.get('status') || 'all';

  const [selected, select] = useState(null);
  const [customizeId, setCustomizeId] = useState(initialShortId);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState(initialStatus);
  const [sort, setSort] = useState('newest');
  const [grouped, setGrouped] = useState(true);
  const [checkedIds, setCheckedIds] = useState([]);
  const [batchKitId, setBatchKitId] = useState('');

  const { list, change, customize, batchAction } = useShorts(token);
  const posts = useQuery({
    queryKey: ['shorts-social-posts', token],
    enabled: Boolean(token),
    queryFn: ({ signal }) => socialApi(token, signal).posts(),
  });
  const videosQuery = useQuery({
    queryKey: ['shorts-videos-list', token],
    enabled: Boolean(token),
    queryFn: ({ signal }) => listVideos(token, { limit: 100 }, signal),
  });
  const brandKitsQuery = useQuery({
    queryKey: ['brand', token, 'kits'],
    enabled: Boolean(token),
    queryFn: ({ signal }) => brandApi(token, signal).list(),
  });

  const byShort = Map.groupBy(posts.data?.posts || [], (p) => p.shortId);
  const videosById = useMemo(
    () => new Map((videosQuery.data?.videos || []).map((v) => [String(v._id), v])),
    [videosQuery.data],
  );
  const brandKits = brandKitsQuery.data?.kits || [];

  const rows = useMemo(() => {
    const filtered = (list.data?.shorts || []).filter((s) => {
      if (filterVideoId && String(s.videoId) !== filterVideoId) return false;
      if (filterBatchId && String(s.generationBatchId) !== filterBatchId) return false;
      if (status !== 'all') {
        if (status === 'failed') {
          if (!s.canRetry) return false;
        } else if (['scheduled', 'published'].includes(status)) {
          if (!byShort.get(s.id)?.some((p) => p.status === status)) return false;
        } else if (s.status !== status) {
          return false;
        }
      }
      if (search.trim() && !s.title.toLowerCase().includes(search.trim().toLowerCase())) return false;
      return true;
    });
    if (sort === 'duration') filtered.sort((a, b) => b.duration - a.duration);
    else if (sort === 'title') filtered.sort((a, b) => a.title.localeCompare(b.title));
    return filtered;
  }, [list.data, filterVideoId, filterBatchId, status, search, sort, byShort]);

  const groups = useMemo(
    () => (grouped ? groupShortsBySource(rows, videosById) : [{ key: 'all', label: null, items: rows }]),
    [grouped, rows, videosById],
  );

  const customizingShort = useMemo(
    () => (list.data?.shorts || []).find((s) => s.id === customizeId) || null,
    [list.data, customizeId],
  );

  function toggleChecked(id) {
    setCheckedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  function runBatch(action) {
    if (!checkedIds.length || batchAction.isPending) return;
    batchAction.mutate(
      {
        shortIds: checkedIds.slice(0, 20),
        action,
        ...(action === 'apply_brand_kit'
          ? { brandKitId: batchKitId || null, applyWatermark: Boolean(batchKitId), applyBrandTemplate: false }
          : {}),
      },
      {
        onSuccess: ({ results }) => {
          const okCount = results.filter((r) => r.ok).length;
          const failCount = results.length - okCount;
          if (failCount > 0) {
            toast.warning(`${okCount} succeeded; ${failCount} skipped or locked.`);
          } else {
            toast.success(`Updated ${okCount} Short${okCount === 1 ? '' : 's'}.`);
          }
        },
        onError: (err) => toast.error(err?.message || 'Batch action failed'),
      },
    );
  }

  const allShorts = list.data?.shorts || [];
  const failedRetryIds = useMemo(
    () => allShorts.filter((s) => s.canRetry || (s.status === 'draft' && Boolean(s.renderError))).map((s) => s.id),
    [allShorts],
  );
  const readyCount = allShorts.filter((s) => s.status === 'ready').length;
  const activeCount = allShorts.filter((s) => ['approved', 'rendering', 'cancelling'].includes(s.status) && !s.canRetry).length;
  const draftCount = allShorts.filter((s) => s.status === 'draft').length;
  const progressTotal = filterBatchId ? rows.length : allShorts.length;
  const progressReady = filterBatchId ? rows.filter((s) => s.status === 'ready').length : readyCount;
  const progressPct = progressTotal > 0 ? Math.round((progressReady / progressTotal) * 100) : 0;

  const readySelectedIds = rows
    .filter((s) => checkedIds.includes(s.id) && s.status === 'ready')
    .map((s) => s.id);

  function retryAllFailed() {
    if (!failedRetryIds.length || batchAction.isPending) return;
    batchAction.mutate(
      { shortIds: failedRetryIds.slice(0, 20), action: 'retry' },
      {
        onSuccess: ({ results }) => {
          const okCount = results.filter((r) => r.ok).length;
          toast.success(`Queued retry for ${okCount} failed Short${okCount === 1 ? '' : 's'}.`);
        },
        onError: (err) => toast.error(err?.message || 'Could not retry failed Shorts'),
      },
    );
  }

  return (
    <main className="studio-page shorts-view">
      <header className="studio-heading">
        <div>
          <h1>Shorts</h1>
          <p>Review, customize captions and branding, render MP4s, and schedule to YouTube.</p>
          {allShorts.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="studio-status" data-tone="success"><i />{readyCount} ready</span>
              {activeCount > 0 && <span className="studio-status" data-tone="neutral"><i />{activeCount} processing</span>}
              {draftCount > 0 && <span className="studio-status" data-tone="neutral"><i />{draftCount} draft</span>}
              {failedRetryIds.length > 0 && <span className="studio-status" data-tone="error"><i />{failedRetryIds.length} failed</span>}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {failedRetryIds.length > 0 && (
            <Button type="button" variant="primary" disabled={batchAction.isPending} onClick={retryAllFailed}>
              Retry Failed Shorts ({failedRetryIds.length})
            </Button>
          )}
          <Link to="/ai-studio" className="studio-shortcut">
            <Icon name="ai-studio" />Generate in AI Studio
          </Link>
        </div>
      </header>

      {(filterVideoId || filterBatchId) && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm" role="status">
          <span>
            Filtered to{' '}
            {filterVideoId ? (videosById.get(filterVideoId)?.title || 'selected video') : ''}
            {filterBatchId ? ' · latest batch' : ''}
          </span>
          <Button type="button" variant="secondary" onClick={() => setSearchParams({})}>
            Show all Shorts
          </Button>
        </div>
      )}

      {progressTotal > 0 && (activeCount > 0 || Boolean(filterBatchId) || failedRetryIds.length > 0) && (
        <section className="short-batch-progress" aria-label="Shorts batch progress" role="status">
          <div className="short-batch-progress-meta">
            <strong>{progressReady} of {progressTotal} Shorts ready</strong>
            <small>
              {[
                activeCount > 0 ? `${activeCount} rendering or queued` : null,
                failedRetryIds.length > 0 ? `${failedRetryIds.length} failed` : null,
                draftCount > 0 && !filterBatchId ? `${draftCount} draft` : null,
              ].filter(Boolean).join(' · ') || 'Batch complete'}
            </small>
          </div>
          <div className="short-batch-progress-bar">
            <div className="short-batch-track">
              <div className="short-batch-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <span>{progressPct}%</span>
          </div>
        </section>
      )}

      <div className="short-filters">
        <label className="library-search">
          <Icon name="search" />
          <Input
            type="search"
            aria-label="Search Shorts"
            placeholder="Search Shorts…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <label>
          Status{' '}
          <AnimatedSelect
            aria-label="Status"
            value={status}
            onValueChange={setStatus}
            options={['all', 'draft', 'approved', 'rendering', 'ready', 'rejected', 'failed', 'scheduled', 'published'].map((s) => ({
              value: s,
              label: s === 'all' ? 'All statuses' : s === 'failed' ? 'Failed renders' : s,
            }))}
          />
        </label>
        <label>
          Sort{' '}
          <AnimatedSelect
            aria-label="Sort"
            value={sort}
            onValueChange={setSort}
            options={[
              { value: 'newest', label: 'Newest first' },
              { value: 'title', label: 'Title A–Z' },
              { value: 'duration', label: 'Longest first' },
            ]}
          />
        </label>
        <label className="flex items-center gap-1 text-sm">
          <input type="checkbox" checked={grouped} onChange={(e) => setGrouped(e.target.checked)} />
          Group by source/batch
        </label>
      </div>

      {rows.length > 0 && (
        <div className="short-batch-bar">
          <Button
            type="button"
            variant="secondary"
            onClick={() => setCheckedIds(rows.slice(0, 20).map((r) => r.id))}
          >
            Select visible ({Math.min(20, rows.length)})
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={checkedIds.length === 0}
            onClick={() => setCheckedIds([])}
          >
            Clear ({checkedIds.length})
          </Button>
          {checkedIds.length > 0 && (
            <>
              <Button type="button" variant="primary" disabled={batchAction.isPending} onClick={() => runBatch('render')}>
                Render selected
              </Button>
              <Button type="button" variant="secondary" disabled={batchAction.isPending} onClick={() => runBatch('retry')}>
                Retry failed
              </Button>
              <AnimatedSelect
                aria-label="Batch Brand Kit"
                value={batchKitId || 'none'}
                onValueChange={(v) => setBatchKitId(v === 'none' ? '' : v)}
                options={[
                  { value: 'none', label: 'Remove Brand Kit' },
                  ...brandKits.map((k) => ({ value: k.id, label: k.name })),
                ]}
              />
              <Button type="button" variant="secondary" disabled={batchAction.isPending} onClick={() => runBatch('apply_brand_kit')}>
                Apply Brand Kit
              </Button>
              {readySelectedIds.length > 0 && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => navigate(`/planner?shortIds=${encodeURIComponent(readySelectedIds.join(','))}`)}
                >
                  Batch Schedule ({readySelectedIds.length} ready)
                </Button>
              )}
            </>
          )}
        </div>
      )}

      <RequestError query={list} />
      {posts.error && <p role="status">Social status unavailable.</p>}
      {change.error && <p role="alert">{change.error.message}</p>}
      {list.isPending && <Loading />}
      {list.data && !rows.length && (
        <Empty icon="shorts" title={list.data.shorts.length ? 'No matching Shorts' : 'No Shorts yet'}>
          <Link to="/ai-studio">Generate Shorts from AI Studio</Link>
        </Empty>
      )}

      {groups.map((group) => (
        <section key={group.key} className="mt-4">
          {group.label && (
            <div className="short-group-head">
              <h2 className="text-sm font-semibold">{group.label}</h2>
              <span className="font-mono text-xs" style={{ color: 'var(--muted)' }}>{group.items.length} Short{group.items.length === 1 ? '' : 's'}</span>
            </div>
          )}
          <div className="short-gallery">
            {group.items.map((short) => (
              <ShortCard
                key={short.id}
                posts={byShort.get(short.id) || []}
                short={short}
                token={token}
                select={select}
                selected={selected === short.id}
                busy={change.isPending}
                change={change.mutate}
                checked={checkedIds.includes(short.id)}
                onToggleCheck={toggleChecked}
                onCustomize={(id) => setCustomizeId(id)}
                onSelectVariant={(newShortId) => setCustomizeId(newShortId)}
              />
            ))}
          </div>
        </section>
      ))}

      <ShortCustomizeDialog
        open={Boolean(customizingShort)}
        onOpenChange={(open) => { if (!open) setCustomizeId(''); }}
        short={customizingShort}
        token={token}
        brandKits={brandKits}
        onCustomize={customize.mutate}
        customizing={customize.isPending}
        onSelectShort={(newShortId) => setCustomizeId(newShortId)}
      />
    </main>
  );
}
