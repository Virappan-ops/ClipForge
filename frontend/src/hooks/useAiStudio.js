import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { aiStudioApi } from '../services/aiStudio.js';
import { brandApi } from '../services/brand.js';
import { useVideoStream } from './useVideoStream.js';

const activeStates = new Set(['queued', 'pending', 'processing', 'retrying']);
export const analysisIsActive = (run) => activeStates.has(run?.status);
export const runPollInterval = (query) => analysisIsActive(query.state.data?.analysis) ? 2000 : false;
export const nextTranscriptPage = ({ page, hasMore }) => hasMore ? page + 1 : undefined;
export function buildAnalysisPayload({ mode = 'standard', stage = '', preferences } = {}) {
  const safeMode = ['enhanced', 'gemini'].includes(mode) ? 'enhanced' : 'standard';
  const safeStage = safeMode === 'standard' && stage === 'vision' ? '' : stage;
  const contentProfile = preferences?.contentProfile;
  const weightsProfile = ['gaming', 'podcast', 'general'].includes(contentProfile) ? contentProfile : null;
  return {
    mode: safeMode,
    ...(mode === 'gemini' && { provider: 'gemini' }),
    ...(mode === 'enhanced' && { provider: 'ollama' }),
    ...(safeStage ? { stages: [safeStage] } : {}),
    ...(weightsProfile ? { weightsProfile } : {}),
    ...(preferences ? { preferences } : {}),
  };
}

export function momentsOverlap(a, b) {
  if (!a || !b || a._id === b._id) return false;
  return Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0.5;
}

export function findOverlappingMomentIds(moments, selectedIds) {
  const selected = moments.filter((m) => selectedIds.includes(m._id));
  const overlaps = new Set();
  for (let i = 0; i < selected.length; i += 1) {
    for (let j = i + 1; j < selected.length; j += 1) {
      if (momentsOverlap(selected[i], selected[j])) {
        overlaps.add(selected[i]._id);
        overlaps.add(selected[j]._id);
      }
    }
  }
  return overlaps;
}

export function selectRecommendedMomentIds(moments, { targetCount = null, maxCount = 12, excludeGenerated = true } = {}) {
  const limit = Number.isInteger(targetCount) && targetCount > 0 ? Math.min(targetCount, maxCount) : 5;
  const eligible = [...moments]
    .filter((m) => {
      if (m.state === 'rejected' || (m.end - m.start) < 15 || (m.end - m.start) > 59) return false;
      if (excludeGenerated) {
        if (m.existingShort && m.existingShort.status !== 'rejected') return false;
        if (Array.isArray(m.overlappingShorts) && m.overlappingShorts.some((s) => s.status !== 'rejected')) return false;
      }
      return true;
    })
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.start - b.start);
  const picked = [];
  for (const cand of eligible) {
    if (picked.length >= limit) break;
    if (picked.some((existing) => momentsOverlap(existing, cand))) continue;
    picked.push(cand);
  }
  return picked.map((m) => m._id);
}

export function sortMomentsList(moments, sortBy = 'score') {
  const list = [...(moments || [])];
  if (sortBy === 'timeline') {
    return list.sort((a, b) => a.start - b.start || (b.score ?? 0) - (a.score ?? 0));
  }
  return list.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.start - b.start);
}

export function seekVideo(player, seconds) {
  if (player?.readyState >= 1 && Number.isFinite(player.duration) && Number.isFinite(seconds) && seconds >= 0) {
    player.currentTime = Math.min(seconds, player.duration);
  }
}

export function useAiStudio(videoId, token) {
  const client = useQueryClient();
  const key = ['ai-studio', token, videoId];
  const enabled = Boolean(token && videoId);
  const capabilities = useQuery({
    queryKey: ['ai-studio', token, 'capabilities'],
    enabled: Boolean(token),
    queryFn: ({ signal }) => aiStudioApi.capabilities(token, signal),
    staleTime: 15_000,
  });
  const brandKits = useQuery({
    queryKey: ['brand', token, 'kits'],
    enabled: Boolean(token),
    queryFn: ({ signal }) => brandApi(token, signal).list(),
    staleTime: 30_000,
  });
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
  const batches = useQuery({
    queryKey: [...key, 'batches', analysis?.id],
    enabled: enabled && Boolean(analysis?.id),
    queryFn: ({ signal }) => aiStudioApi.batches(analysis.id, token, signal),
    refetchInterval: (query) => {
      const list = query.state.data?.batches || [];
      const hasActive = list.some((b) => b.status === 'running' || (b.summary?.active ?? 0) > 0);
      return hasActive ? 2500 : false;
    },
  });
  const start = useMutation({
    mutationFn: (params) => aiStudioApi.start(videoId, token, params),
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey: [...key, 'run'], exact: true });
      client.setQueryData([...key, 'run'], result);
      void client.invalidateQueries({ queryKey: ['background-tasks'] });
    },
  });
  const edit = useMutation({
    mutationFn: ({ id, ...patch }) => aiStudioApi.updateMoment(id, token, patch),
    onSuccess: ({ moment }) => {
      client.setQueryData(momentOptions.queryKey, (previous) => previous && ({
        moments: previous.moments.map((item) => item._id === moment._id ? moment : item),
      }));
      return client.invalidateQueries({ queryKey: momentOptions.queryKey });
    },
  });
  const generateShorts = useMutation({
    mutationFn: ({ runId, ...body }) => aiStudioApi.generateShorts(runId, token, body),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: [...key, 'batches', analysis?.id] });
      void client.invalidateQueries({ queryKey: momentOptions.queryKey });
      void client.invalidateQueries({ queryKey: ['shorts'] });
      void client.invalidateQueries({ queryKey: ['background-tasks'] });
    },
  });
  const retryBatch = useMutation({
    mutationFn: ({ runId, batchId }) => aiStudioApi.retryBatchFailed(runId, batchId, token),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: [...key, 'batches', analysis?.id] });
      void client.invalidateQueries({ queryKey: momentOptions.queryKey });
      void client.invalidateQueries({ queryKey: ['shorts'] });
      void client.invalidateQueries({ queryKey: ['background-tasks'] });
    },
  });
  return { capabilities, brandKits, video, run, analysis, transcript, scenes, signals, moments, batches, start, edit, generateShorts, retryBatch };
}

export function useProxySource(videoId, token, enabled) {
  return useVideoStream(videoId, token, enabled);
}
