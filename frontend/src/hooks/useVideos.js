import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { deleteVideo, importVideo, listVideos, login, uploadVideo, urlImportConfig } from '../services/videos.js';

export function useVideos() {
  const [token, setToken] = useState('');
  const [filters, setFilters] = useState({ page: 1, limit: 20 });
  const queryClient = useQueryClient();
  const videos = useQuery({
    queryKey: ['videos', token, filters], queryFn: () => listVideos(token, filters), enabled: Boolean(token),
  });
  const signIn = useMutation({
    mutationFn: ({ email, password }) => login(email, password),
    onSuccess: (data) => setToken(data.accessToken),
  });
  const upload = useMutation({
    mutationFn: ({ fields, file }) => uploadVideo(token, fields, file),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['videos'] }),
  });
  const importConfig = useQuery({
    queryKey: ['urlImportConfig', token], queryFn: ({ signal }) => urlImportConfig(token, signal), enabled: Boolean(token),
  });
  const urlImport = useMutation({
    mutationFn: (fields) => importVideo(token, fields),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['videos'] }),
  });
  const remove = useMutation({
    mutationFn: (id) => deleteVideo(token, id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['videos'] }),
  });
  return { token, filters, setFilters, videos, signIn, upload, remove, importConfig, urlImport };
}
