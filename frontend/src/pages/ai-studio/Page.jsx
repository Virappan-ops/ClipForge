import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import AnalysisProgress from '../../components/ai-studio/AnalysisProgress.jsx';
import HypeCurve from '../../components/ai-studio/HypeCurve.jsx';
import MomentsPanel from '../../components/ai-studio/MomentsPanel.jsx';
import Panel from '../../components/ai-studio/Panel.jsx';
import TranscriptPanel from '../../components/ai-studio/TranscriptPanel.jsx';
import VideoPlayer from '../../components/ai-studio/VideoPlayer.jsx';
import { analysisIsActive, seekVideo, useAiStudio, useProxySource } from '../../hooks/useAiStudio.js';
import { useVideos } from '../../hooks/useVideos.js';
import { useCreateShort } from '../../hooks/useShorts.js';

function panelState(query, run, stage) {
  const status = run?.stages.find(({ name }) => name === stage)?.status;
  return { loading: Boolean(run && query.isPending), error: query.error, retry: query.refetch,
    waiting: analysisIsActive(run) && ['pending', 'queued', 'processing', 'retrying'].includes(status) };
}

export default function AiStudioPage() {
  const { videoId = '' } = useParams();
  const navigate = useNavigate();
  const { token, signIn, videos, filters, setFilters } = useVideos();
  const studio = useAiStudio(videoId, token);
  const create = useCreateShort(token);
  const player = useRef(null);
  const [readyUrl, setReadyUrl] = useState(null);
  const [failedUrl, setFailedUrl] = useState(null);
  const selected = studio.video.data?.video;
  const proxyAvailable = Boolean(token && selected?.proxyPath);
  const proxy = useProxySource(videoId, token, proxyAvailable);
  const decodeError = proxy.url && failedUrl === proxy.url ? new Error('Could not play the generated proxy.') : null;
  const canSeek = Boolean(proxy.url && readyUrl === proxy.url && !decodeError);
  const seek = (seconds) => seekVideo(player.current, seconds);
  const { analysis, transcript, scenes, signals, moments } = studio;
  const options = videos.data?.videos ?? [];
  const transcriptWords = transcript.data?.pages.flatMap(({ words }) => words) ?? [];
  const signalArtifact = signals.data?.analysis;

  return <main className="mx-auto grid max-w-5xl gap-4 px-6 py-10">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-3xl font-semibold">AI Studio</h1>
      <Link to="/videos">Video Library</Link>
      <Link to="/shorts">Shorts Manager</Link>
    </div>
    {!token && <Panel title="Sign in" loading={signIn.isPending} error={signIn.error}>
      <form className="mt-2 flex flex-wrap gap-2" onSubmit={(event) => {
        event.preventDefault();
        const input = new FormData(event.currentTarget);
        signIn.mutate({ email: input.get('email'), password: input.get('password') });
      }}>
        <label>Email <input name="email" type="email" required /></label>
        <label>Password <input name="password" type="password" required /></label>
        <button type="submit" disabled={signIn.isPending}>Sign in</button>
      </form>
    </Panel>}
    {token && <Panel title="Select a video" loading={videos.isPending} error={videos.error} retry={videos.refetch}
      empty={videos.data?.total === 0 && 'No videos in your library.'}>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label>Video <select value={videoId} onChange={(event) => {
          const id = event.target.value;
          navigate(id ? `/ai-studio/${encodeURIComponent(id)}` : '/ai-studio');
        }}>
          <option value="">Select a video</option>
          {videoId && !options.some(({ _id }) => _id === videoId) &&
            <option value={videoId}>{selected?.title ?? 'Selected video'}</option>}
          {options.map(({ _id, title }) => <option key={_id} value={_id}>{title}</option>)}
        </select></label>
        <button type="button" disabled={filters.page <= 1}
          onClick={() => setFilters({ ...filters, page: filters.page - 1 })}>Previous page</button>
        <button type="button" disabled={filters.page * filters.limit >= (videos.data?.total ?? 0)}
          onClick={() => setFilters({ ...filters, page: filters.page + 1 })}>Next page</button>
      </div>
    </Panel>}
    {token && videoId && !selected && <Panel title="Selected video" loading={studio.video.isPending}
      error={studio.video.error} retry={studio.video.refetch} />}
    {token && selected && <>
      <AnalysisProgress run={analysis} active={analysisIsActive(analysis)}
        ready={Boolean(selected.proxyPath && selected.audioPath) && selected.status !== 'deleting'}
        loading={studio.run.isPending} error={studio.run.error} retryPoll={studio.run.refetch}
        mutation={studio.start} start={studio.start.mutate} />
      <VideoPlayer playerRef={player} available={proxyAvailable} url={proxy.url} onRetry={proxy.retry}
        pending={proxyAvailable && !proxy.error && !proxy.url} error={proxy.error || decodeError}
        onReady={() => setReadyUrl(proxy.url)} onError={() => setFailedUrl(proxy.url)} />
      <Panel title="Scenes" {...panelState(scenes, analysis, 'scenes')}
        empty={!scenes.data?.scenes.length && (analysisIsActive(analysis) ? 'Waiting for scenes.' : 'No scene markers available.')}>
        <ul className="mt-2 flex flex-wrap gap-2">{scenes.data?.scenes.map(({ index, start }) =>
          <li key={index}><button type="button" disabled={!canSeek} onClick={() => seek(start)}>
            Scene {index + 1} · {start.toFixed(2)} s
          </button></li>)}</ul>
      </Panel>
      <TranscriptPanel {...panelState(transcript, analysis, 'transcribe')} words={transcriptWords}
        canSeek={canSeek} seek={seek} hasNextPage={transcript.hasNextPage}
        fetchingNext={transcript.isFetchingNextPage} nextPage={() => transcript.fetchNextPage()} />
      <HypeCurve {...panelState(signals, analysis, 'signals')} series={signalArtifact?.provisionalHype}
        duration={signalArtifact?.duration} />
      <MomentsPanel {...panelState(moments, analysis, 'score')} moments={moments.data?.moments ?? []}
        mutation={studio.edit} change={studio.edit.mutate}
        create={create}
        stageReasons={analysis?.stages.filter(({ name, status }) =>
          (name === 'vision' || name === 'rerank') && status === 'unavailable') ?? []} />
    </>}
  </main>;
}
