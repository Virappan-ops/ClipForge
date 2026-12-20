import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Progress } from 'radix-ui';
import { useDashboard } from '../../hooks/useDashboard.js';
import { useBackgroundTasks } from '../../hooks/useBackgroundTasks.js';
import { aiStudioApi } from '../../services/aiStudio.js';
import { Button } from '../../components/ui/Surfaces.jsx';
import { Icon } from '../../components/ui/Identity.jsx';
import { Loading } from '../../components/ui/Feedback.jsx';
import { MediaFrame } from '../../components/ui/MediaFrame.jsx';
import { IngestChips } from '../../components/ui/IngestChips.jsx';
import { Status, Empty, Panel, ProjectLink, RequestError, dateLabel } from '../../components/ui/StudioData.jsx';

function Metrics({ data }) {
  const real = data.realTotals || {};
  const shortsSub = [
    real.shortsTotal ? `${real.shortsTotal} total` : null,
    real.shortsRendering ? `${real.shortsRendering} active` : null,
    real.shortsFailed ? `${real.shortsFailed} failed` : null,
  ].filter(Boolean).join(' · ') || null;
  const metrics = [
    ['videos', 'Library videos', real.videos ?? data.totals?.videos, null],
    ['shorts', 'Ready Shorts', real.shortsReady, shortsSub],
    ['planner', 'Scheduled YouTube', real.scheduledPosts, real.connectedChannels ? `${real.connectedChannels} channel` : 'No channel'],
    ['youtube', 'Published Shorts', real.publishedPosts, null],
  ];
  return (
    <dl className="studio-metrics" aria-label="Workspace metrics">
      {metrics.map(([icon, label, value, sub]) => (
        <div key={label}>
          <dt><Icon name={icon} size={15} />{label}</dt>
          <dd className={Number.isFinite(value) ? '' : 'metric-unavailable'}>
            {Number.isFinite(value) ? value.toLocaleString() : 'Unavailable'}
            {sub && <span className="ml-2 font-sans text-xs font-normal" style={{ color: 'var(--muted)' }}>{sub}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function QueueRow({ job, project }) {
  return (
    <li className="queue-row">
      <div><strong>{job.type}</strong><Status value={job.state} /></div>
      {project && <small>{project.title}</small>}
      {job.percentageAvailable ? (
        <div className="queue-meter">
          <Progress.Root className="meter" value={job.progress} aria-label={job.type + ' progress'}>
            <Progress.Indicator style={{ width: job.progress + '%' }} />
          </Progress.Root>
          <small>{job.progress}%</small>
        </div>
      ) : (
        <small>Percentage unavailable</small>
      )}
    </li>
  );
}

function ProviderReadiness({ capabilities, isPending, error }) {
  if (isPending) return <p role="status">Checking AI providers…</p>;
  if (error) return <p className="studio-error" role="status">Provider status unavailable.</p>;
  if (!capabilities) return <p role="status">Sign in to view provider readiness.</p>;

  const gpuStatus = capabilities.gpu?.status || (capabilities.enhancedAvailable ? 'idle' : 'unavailable');
  const visionCap = capabilities.capabilities?.vision;
  const rerankCap = capabilities.capabilities?.rerank;
  const geminiCap = capabilities.gemini;

  return (
    <ul className="provider-readiness-list">
      <li>
        <div>
          <strong>Ollama Vision</strong>
          <small>{visionCap?.model || 'Not configured'}</small>
        </div>
        <Status value={visionCap?.status || (visionCap?.available ? 'available' : 'unavailable')} />
      </li>
      <li>
        <div>
          <strong>Ollama Rerank</strong>
          <small>{rerankCap?.model || 'Not configured'}</small>
        </div>
        <Status value={rerankCap?.status || (rerankCap?.available ? 'available' : 'unavailable')} />
      </li>
      <li>
        <div>
          <strong>Shared GPU Lock</strong>
          <small>
            {gpuStatus === 'recovery_required'
              ? 'Requires guarded recovery'
              : gpuStatus === 'busy'
                ? 'Running local job'
                : gpuStatus === 'idle'
                  ? 'Ready for local AI'
                  : 'Status unavailable'}
          </small>
        </div>
        <Status value={gpuStatus} />
      </li>
      <li>
        <div>
          <strong>Gemini Cloud</strong>
          <small>{geminiCap?.model || geminiCap?.configuredModels?.model || 'Optional cloud provider'}</small>
        </div>
        <Status value={geminiCap?.status || (geminiCap?.available ? 'available' : 'unavailable')} />
      </li>
    </ul>
  );
}

export default function DashboardPage() {
  const { token, summary, activity, jobs, streamError, queueKnown } = useDashboard();
  const backgroundTasks = useBackgroundTasks();
  const capabilitiesQuery = useQuery({
    queryKey: ['ai-capabilities', token],
    enabled: Boolean(token),
    queryFn: ({ signal }) => aiStudioApi.capabilities(token, signal),
    staleTime: 30_000,
    retry: 1,
  });
  const activeTasks = backgroundTasks.data?.active ?? [];
  const ingestTasksByVideo = new Map(
    (backgroundTasks.data?.tasks ?? [])
      .filter((t) => t.kind === 'ingest' && t.videoId && t.stage !== 'completed')
      .map((t) => [String(t.videoId), t]),
  );
  const projects = summary.data?.recentProjects || [];
  const recentShorts = summary.data?.recentShorts || [];
  const failedShorts = summary.data?.failedShorts || [];
  const upcomingPosts = summary.data?.upcomingPosts || [];
  const continueGen = summary.data?.continueGeneration || null;
  const continueVideo = continueGen ? projects.find((v) => String(v._id) === String(continueGen.videoId)) : null;
  const continueTask = continueGen ? ingestTasksByVideo.get(String(continueGen.videoId)) : null;

  return (
    <main className="studio-page dashboard-view">
      <header className="dash-header">
        <div>
          <h1>ClipForge Studio</h1>
          <p>Upload long videos, analyze highlights, batch-render captioned 9:16 Shorts, and schedule to YouTube.</p>
        </div>
        <div className="dash-actions">
          <Button asChild variant="primary">
            <Link to="/videos?upload=1"><Icon name="upload" size={15} />Upload video</Link>
          </Button>
          <Button asChild variant="secondary">
            <Link to={continueGen ? `/ai-studio/${encodeURIComponent(continueGen.videoId)}` : '/ai-studio'}>
              <Icon name="ai-studio" size={15} />{continueGen ? 'Continue AI run' : 'AI Studio'}
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link to="/shorts"><Icon name="shorts" size={15} />Review Shorts</Link>
          </Button>
        </div>
      </header>

      {summary.isPending && <Loading />}
      <RequestError query={summary} />
      {summary.data && <Metrics data={summary.data} />}

      {continueGen && (
        <section className="dash-continue" aria-label="Continue generation">
          <div className="dash-continue-meta">
            <div className="dash-continue-top">
              <span className="dash-continue-eyebrow">Resume workflow</span>
              <strong>{continueGen.videoTitle}</strong>
            </div>
            {(continueVideo || continueTask) && (
              <IngestChips video={continueVideo} task={continueTask} />
            )}
          </div>
          <Button asChild variant="secondary">
            <Link to={`/ai-studio/${encodeURIComponent(continueGen.videoId)}`}>
              Open in AI Studio <Icon name="arrow" size={14} />
            </Link>
          </Button>
        </section>
      )}

      <div className="dashboard-grid">
        <div>
          <Panel
            title="Recent source videos"
            action={<Link to="/videos">View library <Icon name="arrow" size={14} /></Link>}
          >
            {projects.length > 0 ? (
              <ul className="studio-list">
                {projects.map((v) => (
                  <li key={v._id}>
                    <ProjectLink video={v} />
                    <time>{dateLabel(v.createdAt)}</time>
                    <Status value={v.proxyPath && v.audioPath && v.status !== 'deleting' ? 'media_ready' : v.status} />
                  </li>
                ))}
              </ul>
            ) : (
              summary.data && (
                <Empty icon="videos" title="No videos yet">
                  <Link to="/videos?upload=1">Upload your first long video</Link>
                </Empty>
              )
            )}
          </Panel>

          <Panel
            title="Latest generated Shorts"
            action={<Link to="/shorts">All Shorts <Icon name="arrow" size={14} /></Link>}
          >
            {recentShorts.length > 0 ? (
              <div className="dash-shorts-strip">
                {recentShorts.slice(0, 6).map((s) => (
                  <Link key={s._id} className="dash-short-card" to={`/shorts?shortId=${encodeURIComponent(s._id)}`}>
                    <div className="dash-short-frame">
                      <MediaFrame kind="short" id={s._id} enabled={s.status === 'ready'} />
                      <Status value={s.status} />
                      {Number.isFinite(s.duration) && (
                        <span className="dash-short-len">{s.duration.toFixed(1)}s</span>
                      )}
                    </div>
                    <strong>{s.title}</strong>
                  </Link>
                ))}
              </div>
            ) : (
              summary.data && (
                <Empty icon="shorts" title="No Shorts generated yet">
                  <Link to="/ai-studio">Pick highlights in AI Studio</Link>
                </Empty>
              )
            )}
          </Panel>

          {failedShorts.length > 0 && (
            <Panel
              title="Failed items requiring attention"
              action={<Link to="/shorts?status=failed">Retry failed <Icon name="arrow" size={14} /></Link>}
            >
              <ul className="studio-list">
                {failedShorts.map((f) => (
                  <li key={f._id}>
                    <Link to={`/shorts?shortId=${encodeURIComponent(f._id)}`}>{f.title}</Link>
                    <small className="form-error">{f.renderError || 'Render failed'}</small>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <Panel
            title="Recent activity"
            action={<Link to="/social-hub">Publishing <Icon name="arrow" size={14} /></Link>}
          >
            <RequestError query={activity} />
            {activity.isPending && <Loading />}
            {activity.data?.activity.length === 0 && <Empty icon="health" title="No recent activity" />}
            <ul className="studio-list activity-list">
              {activity.data?.activity.map((item, i) => (
                <li key={item.refId + '-' + i}>
                  <Icon name={item.kind === 'video' ? 'upload' : item.kind === 'short' ? 'shorts' : item.kind === 'publish' ? 'social-hub' : 'health'} />
                  <span>
                    {item.kind === 'video'
                      ? `Uploaded ${item.title}`
                      : item.kind === 'short'
                        ? `Short "${item.title}" · ${item.state}`
                        : `${item.type} · ${item.state}`}
                  </span>
                  <time>{dateLabel(item.at, true)}</time>
                </li>
              ))}
            </ul>
          </Panel>
        </div>

        <div>
          <Panel
            title="AI provider readiness"
            action={<Link to="/health">Health <Icon name="arrow" size={14} /></Link>}
          >
            <ProviderReadiness
              capabilities={capabilitiesQuery.data}
              isPending={Boolean(token) && capabilitiesQuery.isPending}
              error={capabilitiesQuery.error}
            />
          </Panel>

          {upcomingPosts.length > 0 && (
            <Panel
              title="Upcoming YouTube schedule"
              action={<Link to="/planner">Open Planner <Icon name="arrow" size={14} /></Link>}
            >
              <ul className="studio-list">
                {upcomingPosts.map((p) => (
                  <li key={p._id}>
                    <Link to={`/planner?shortIds=${encodeURIComponent(p.shortId)}`}>{p.metadata?.title || 'YouTube upload'}</Link>
                    <time>{dateLabel(p.scheduledAt || p.uploadAt, true)}</time>
                    <Status value={p.status} />
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <Panel title="Active pipelines &amp; queue" action={<Icon name="health" size={15} />}>
            {activeTasks.length > 0 && (
              <ul className="mb-2 grid gap-2 p-3 text-sm">
                {activeTasks.slice(0, 6).map((task) => (
                  <li key={task.id} className="rounded border p-2" style={{ borderColor: 'var(--border)' }}>
                    <div className="flex items-center justify-between gap-2">
                      <strong>{task.title}</strong>
                      <Status value={task.status} />
                    </div>
                    <small style={{ color: 'var(--muted)' }}>{task.stageLabel || task.detail}</small>
                  </li>
                ))}
              </ul>
            )}
            {streamError && <p role="status">{streamError}</p>}
            {jobs.length ? (
              <ul>{jobs.map((job) => <QueueRow key={job._id} job={job} project={projects.find((v) => v._id === job.refId)} />)}</ul>
            ) : activeTasks.length === 0 ? (
              queueKnown ? <Empty icon="layers" title="All pipelines idle" /> : <p role="status">Checking processing status…</p>
            ) : null}
          </Panel>
        </div>
      </div>
    </main>
  );
}
