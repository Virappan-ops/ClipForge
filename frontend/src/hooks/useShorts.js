import { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { shortsApi } from '../services/shorts.js';

export function useCreateShort(token) {
  return useMutation({ mutationFn: ({ id, layout }) => shortsApi.create(token, id, layout) });
}

export function useShorts(token) {
  const client = useQueryClient();
  const key = ['shorts', token];
  const list = useQuery({
    queryKey: key,
    enabled: Boolean(token),
    refetchInterval: 2500,
    queryFn: ({ signal }) => shortsApi.list(token, signal),
  });
  const change = useMutation({
    mutationFn: ({ short, action }) => action === 'delete' ? shortsApi.remove(token, short.id) : shortsApi.action(token, short, action),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({ queryKey: ['background-tasks'] });
    },
  });
  const customize = useMutation({
    mutationFn: ({ shortId, ...body }) => shortsApi.customize(token, shortId, body),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({ queryKey: ['background-tasks'] });
    },
  });
  const batchAction = useMutation({
    mutationFn: (body) => shortsApi.batchAction(token, body),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({ queryKey: ['background-tasks'] });
    },
  });
  return { list, change, customize, batchAction };
}

export function groupShortsBySource(shorts, videosById = new Map()) {
  const groups = new Map();
  for (const short of shorts) {
    const key = short.generationBatchId
      ? `batch:${short.generationBatchId}`
      : `video:${short.videoId || 'unknown'}`;
    if (!groups.has(key)) {
      const videoTitle = videosById.get(String(short.videoId))?.title || 'Video Project';
      const label = short.generationBatchId
        ? `${videoTitle} · Generated Batch`
        : videoTitle;
      groups.set(key, { key, videoId: short.videoId, batchId: short.generationBatchId, label, items: [] });
    }
    groups.get(key).items.push(short);
  }
  return [...groups.values()];
}

export function useShortFile(token, id) {
  const [result, setResult] = useState({});
  useEffect(() => {
    if (!token || !id) return;
    const controller = new AbortController();
    let url;
    shortsApi.file(token, id, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setResult({ token, id, url });
    }).catch((error) => { if (!controller.signal.aborted) setResult({ token, id, error }); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [token, id]);
  return result.token === token && result.id === id ? result : {};
}
