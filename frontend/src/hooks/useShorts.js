import { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { shortsApi } from '../services/shorts.js';

export function useCreateShort(token) {
  return useMutation({ mutationFn: ({ id, layout }) => shortsApi.create(token, id, layout) });
}

export function useShorts(token) {
  const client = useQueryClient();
  const key = ['shorts', token];
  const list = useQuery({ queryKey: key, enabled: Boolean(token), refetchInterval: 2000,
    queryFn: ({ signal }) => shortsApi.list(token, signal) });
  const change = useMutation({ mutationFn: ({ short, action }) => shortsApi.action(token, short, action),
    onSettled: () => client.invalidateQueries({ queryKey: key }) });
  return { list, change };
}

export function useShortFile(token, id) {
  const [result, setResult] = useState({});
  useEffect(() => {
    if (!token || !id) return;
    const controller = new AbortController();
    let url;
    shortsApi.file(token, id, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setResult({ token, id, url });
    }).catch(error => { if (!controller.signal.aborted) setResult({ token, id, error }); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [token, id]);
  return result.token === token && result.id === id ? result : {};
}

