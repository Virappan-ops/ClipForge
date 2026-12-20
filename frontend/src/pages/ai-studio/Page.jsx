import {Icon} from '../../components/ui/Identity.jsx';
import {AnimatedCombobox} from '../../components/ui/Combobox.jsx';
import {Button} from '../../components/ui/Surfaces.jsx';
import {Tabs} from 'radix-ui';
import '../../styles/discovery.css';
import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import AnalysisProgress from '../../components/ai-studio/AnalysisProgress.jsx';
import HypeCurve from '../../components/ai-studio/HypeCurve.jsx';
import MomentsPanel from '../../components/ai-studio/MomentsPanel.jsx';
import Panel from '../../components/ai-studio/Panel.jsx';
import TranscriptPanel from '../../components/ai-studio/TranscriptPanel.jsx';
import VideoPlayer from '../../components/ai-studio/VideoPlayer.jsx';
import { analysisIsActive, seekVideo, useAiStudio, useProxySource } from '../../hooks/useAiStudio.js';
import { useBackgroundTasks } from '../../hooks/useBackgroundTasks.js';
import { useVideos } from '../../hooks/useVideos.js';
import { useCreateShort } from '../../hooks/useShorts.js';
import { Status } from '../../components/ui/StudioData.jsx';
import FilmstripTransform from '../../components/marketing/FilmstripTransform.jsx';

function panelState(query, run, stage) {
  const status = run?.stages.find(({ name }) => name === stage)?.status;
  return { loading: Boolean(run && query.isPending), error: query.error, retry: query.refetch,
    waiting: analysisIsActive(run) && ['pending', 'queued', 'processing', 'retrying'].includes(status) };
}

export default function AiStudioPage() {
  const { videoId = '' } = useParams();
  const navigate = useNavigate();
  const { token, videos, filters, setFilters } = useVideos();
  const backgroundTasks = useBackgroundTasks();
  const analysisTasks = (backgroundTasks.data?.tasks || []).filter(t => t.kind === 'analysis');
  const activeIngestTask = videoId
    ? (backgroundTasks.data?.tasks || []).find(t => t.kind === 'ingest' && String(t.videoId) === String(videoId) && t.stage !== 'completed') || null
    : null;
  const studio = useAiStudio(videoId, token);
  const create = useCreateShort(token);
  const [time,setTime]=useState(0);
  const player = useRef(null);
  const [readyUrl, setReadyUrl] = useState(null);
  const [failedUrl, setFailedUrl] = useState(null);
  const selected = studio.video.data?.video;
  const proxyAvailable = Boolean(token && selected?.proxyPath);
  const proxy = useProxySource(videoId, token, proxyAvailable);
  const decodeError = proxy.url && failedUrl === proxy.url ? new Error('Could not play the generated proxy.') : null;
  const canSeek = Boolean(proxy.url && readyUrl === proxy.url && !decodeError);
  const seek = seconds => {if(canSeek){seekVideo(player.current,seconds);setTime(player.current.currentTime)}};
  const { analysis, transcript, scenes, signals, moments } = studio;
  const options = videos.data?.videos ?? [];
  const transcriptWords = transcript.data?.pages.flatMap(({ words }) => words) ?? [];
  const signalArtifact = signals.data?.analysis;
  const activeStep = !videoId
    ? 1
    : !analysis
      ? 2
      : analysisIsActive(analysis)
        ? 3
        : (studio.batches.data?.batches?.length ?? 0) > 0
          ? 5
          : (moments.data?.moments?.length ?? 0) > 0
            ? 4
            : 2;
  const studioSteps = ['Choose video', 'Configure AI', 'Analyze', 'Review highlights', 'Generate Shorts'];

  return <main className="studio-page discovery">
    <header className="studio-heading"><div>
      <h1>AI Studio</h1>
      <p>Turn long footage into captioned, branded vertical Shorts in five guided steps.</p></div><div className="studio-actions"><Link className="cf-button secondary" to="/videos"><Icon name="videos" size={15}/>Video Library</Link>
      <Link className="cf-button secondary" to="/shorts"><Icon name="shorts" size={15}/>Shorts</Link>
    </div></header>
    <nav aria-label="AI workflow progress" className="ai-stepper">
      {studioSteps.map((label, idx) => {
        const stepNum = idx + 1;
        const done = stepNum < activeStep;
        const current = stepNum === activeStep;
        const state = done ? 'done' : current ? 'current' : 'pending';
        return (
          <span key={label} className="ai-step" data-state={state} aria-current={current ? 'step' : undefined}>
            <span className="ai-step-num" aria-hidden="true">{done ? '✓' : stepNum}</span>
            <span>{label}</span>
          </span>
        );
      })}
    </nav>

    {token && <Panel title="Select a video" loading={videos.isPending} error={videos.error} retry={videos.refetch}
      empty={videos.data?.total === 0 && 'No videos in your library.'}>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label>Video <AnimatedCombobox aria-label="Video" value={videoId} placeholder="Select a video" searchPlaceholder="Search loaded videos…" onValueChange={id => {
          navigate(id ? `/ai-studio/${encodeURIComponent(id)}` : '/ai-studio');
        }} options={[
          { value: '', label: 'Select a video' },
          ...(videoId && !options.some(({ _id }) => _id === videoId) ? [{ value: videoId, label: selected?.title ?? 'Selected video' }] : []),
          ...options.map(({ _id, title }) => ({ value: _id, label: title })),
        ]} /></label>
        <Button type="button" variant="secondary" disabled={filters.page <= 1}
          onClick={() => setFilters({ ...filters, page: filters.page - 1 })}>Previous page</Button>
        <Button type="button" variant="secondary" disabled={filters.page * filters.limit >= (videos.data?.total ?? 0)}
          onClick={() => setFilters({ ...filters, page: filters.page + 1 })}>Next page</Button>
      </div>
    </Panel>}
    {token && !videoId && analysisTasks.length > 0 && <Panel title="Active and recent analysis runs">
      <ul className="cf-inline-tasks-list">
        {analysisTasks.slice(0, 6).map((task) => <li key={task.id}>
          <div>
            <strong>{task.title}</strong>
            <small>{[task.detail, task.stageLabel, task.error || task.waitingReason].filter(Boolean).join(' · ')}</small>
          </div>
          <div className="flex items-center gap-2">
            <Status value={task.status} />
            <Link to={task.route}>Open run</Link>
          </div>
        </li>)}
      </ul>
    </Panel>}
    {token && !videoId && <section className="mt-4" aria-label="How AI Studio transforms footage"><FilmstripTransform compact /></section>}
    {token && videoId && !selected && <Panel title="Selected video" loading={studio.video.isPending}
      error={studio.video.error} retry={studio.video.refetch} />}
    {token && selected && <div className="discovery-grid">
      <div className="analysis-rail"><AnalysisProgress run={analysis} active={analysisIsActive(analysis)}
        ready={Boolean(selected.proxyPath && selected.audioPath) && selected.status !== 'deleting'}
        video={selected} ingestTask={activeIngestTask}
        loading={studio.run.isPending} error={studio.run.error} retryPoll={studio.run.refetch}
        mutation={studio.start} start={studio.start.mutate} capabilities={studio.capabilities.data}
        brandKits={studio.brandKits.data?.kits ?? []} /></div><div className="analysis-main">
      <VideoPlayer playerRef={player} available={proxyAvailable} url={proxy.url} onRetry={proxy.retry}
        pending={proxyAvailable && !proxy.error && !proxy.url} error={proxy.error || decodeError}
        onTime={setTime} onReady={() => {setReadyUrl(proxy.url);setTime(0)}} onError={() => setFailedUrl(proxy.url)} />
      <p className="source-caption"><strong>{selected.title}</strong> {[selected.game, selected.meta?.width&&selected.meta?.height ? selected.meta.width+' × '+selected.meta.height : null, Number.isFinite(selected.meta?.duration)?selected.meta.duration.toFixed(1)+' s':null].filter(Boolean).join(' · ')}</p>
      <HypeCurve {...panelState(signals, analysis, 'signals')} series={signalArtifact?.provisionalHype} duration={signalArtifact?.duration} {...{time,seek,canSeek}}/>
      <Tabs.Root defaultValue="moments" className="discovery-review"><Tabs.List className="cf-tabs" aria-label="Analysis results">{['moments','transcript','scenes'].map(name=><Tabs.Trigger key={name} value={name}>{name}</Tabs.Trigger>)}</Tabs.List><Tabs.Content value="scenes">
      <Panel title="Scenes" {...panelState(scenes, analysis, 'scenes')}
        empty={!scenes.data?.scenes.length && (analysisIsActive(analysis) ? 'Waiting for scenes.' : 'No scene markers available.')}>
        <ul className="mt-2 flex flex-wrap gap-2">{scenes.data?.scenes.map(({ index, start,end }) =>
          <li key={index}><button type="button" aria-current={time>=start && time<end ? "time":undefined} disabled={!canSeek} onClick={() => seek(start)}>
            Scene {index + 1} · {start.toFixed(2)} s
          </button></li>)}</ul>
      </Panel>
      </Tabs.Content><Tabs.Content value="transcript"><TranscriptPanel time={time} {...panelState(transcript, analysis, 'transcribe')} words={transcriptWords}
        canSeek={canSeek} seek={seek} hasNextPage={transcript.hasNextPage}
        fetchingNext={transcript.isFetchingNextPage} nextPage={() => transcript.fetchNextPage()} />
      </Tabs.Content><Tabs.Content value="moments">
      <MomentsPanel
        videoId={videoId}
        analysisRun={analysis}
        {...{seek,canSeek,time}}
        {...panelState(moments, analysis, 'score')}
        moments={moments.data?.moments ?? []}
        mutation={studio.edit}
        change={studio.edit.mutate}
        create={create}
        brandKits={studio.brandKits.data?.kits ?? []}
        batches={studio.batches.data?.batches ?? []}
        generateShorts={studio.generateShorts}
        retryBatch={studio.retryBatch}
        stageReasons={analysis?.stages.filter(({ name, status }) =>
          (name === 'vision' || name === 'rerank') && ['unavailable', 'failed', 'partial', 'skipped'].includes(status)) ?? []} />
    </Tabs.Content></Tabs.Root></div></div>}
  </main>;
}
