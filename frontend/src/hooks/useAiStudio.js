import { useEffect, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { aiStudioApi } from '../services/aiStudio.js';

const activeStates = new Set(['queued', 'pending', 'processing', 'retrying']);
export const analysisIsActive = (run) => activeStates.has(run?.status);
export const runPollInterval = (query) => analysisIsActive(query.state.data?.analysis) ? 2000 : false;
export const nextTranscriptPage = ({ page, hasMore }) => hasMore ? page + 1 : undefined;

export function seekVideo(player, seconds) {
  if (player?.readyState >= 1 && Number.isFinite(player.duration) && Number.isFinite(seconds) && seconds >= 0) {
    player.currentTime = Math.min(seconds, player.duration);
  }
}

export function useAiStudio(videoId, token) {
  const client = useQueryClient();
  const key = ['ai-studio', token, videoId];
  const enabled = Boolean(token && videoId);
  const video = useQuery({ queryKey: [...key, 'video'], enabled,
    queryFn: ({ signal }) => aiStudioApi.video(videoId, token, signal) });
  const run = useQuery({ queryKey: [...key, 'run'], enabled,
    queryFn: ({ signal }) => aiStudioApi.analysis(videoId, token, signal), refetchInterval: runPollInterval });
  const analysis = run.data?.analysis;
  const artifactOptions = (panel, stage) => {
    const status = analysis?.stages.find((item) => item.name === stage)?.status;
    return { queryKey: [...key, panel, analysis?.id, status], enabled: enabled && Boolean(analysis?.id) };
  };
  const transcript = useInfiniteQuery({
    ...artifactOptions('transcript', 'transcribe'), initialPageParam: 1, getNextPageParam: nextTranscriptPage,
    queryFn: ({ signal, pageParam }) => aiStudioApi.artifact(videoId, token, 'transcript', analysis.id, signal, pageParam),
  });
  const scenes = useQuery({ ...artifactOptions('scenes', 'scenes'),
    queryFn: ({ signal }) => aiStudioApi.artifact(videoId, token, 'scenes', analysis.id, signal) });
  const signals = useQuery({ ...artifactOptions('signals', 'signals'),
    queryFn: ({ signal }) => aiStudioApi.artifact(videoId, token, 'signals', analysis.id, signal) });
  const momentOptions = artifactOptions('moments', 'score');
  const moments = useQuery({ ...momentOptions,
    queryFn: ({ signal }) => aiStudioApi.artifact(videoId, token, 'moments', analysis.id, signal) });
  const start = useMutation({
    mutationFn: (params) => aiStudioApi.start(videoId, token, params),
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey: [...key, 'run'], exact: true });
      client.setQueryData([...key, 'run'], result);
    },
  });
  const edit = useMutation({
    mutationFn: ({ id, state }) => aiStudioApi.updateMoment(id, token, state),
    onSuccess: ({ moment }) => {
      client.setQueryData(momentOptions.queryKey, (previous) => previous && ({
        moments: previous.moments.map((item) => item._id === moment._id ? moment : item),
      }));
      return client.invalidateQueries({ queryKey: momentOptions.queryKey });
    },
  });
  return { video, run, analysis, transcript, scenes, signals, moments, start, edit };
}

export function useProxySource(videoId, token, enabled) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState({});
  const identity = JSON.stringify([videoId, token, attempt]);
  useEffect(() => {
    if (!enabled) return;
    let objectUrl;
    const controller = new AbortController();
    aiStudioApi.proxy(videoId, token, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setResult({ identity, url: objectUrl });
    }).catch((error) => {
      if (!controller.signal.aborted) setResult({ identity, error });
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [videoId, token, enabled, identity]);
  return { ...(enabled && result.identity === identity ? result : {}),
    retry: () => setAttempt((previous) => previous + 1) };
}
