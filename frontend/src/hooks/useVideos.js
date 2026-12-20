import { useSession } from '../services/session.js';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { deleteVideo, importVideo, listVideos, uploadVideo, urlImportConfig } from '../services/videos.js';

export function useVideos() {
  const token = useSession(state => state.token);
  const [filters, setFilters] = useState({ page: 1, limit: 20 });
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['videos'] });
    void queryClient.invalidateQueries({ queryKey: ['background-tasks'] });
  };
  const videos = useQuery({
    queryKey: ['videos', token, filters],
    queryFn: () => listVideos(token, filters),
    enabled: Boolean(token),
    refetchInterval: (query) => (query.state.data?.videos?.some((v) =>
      ['uploaded', 'processing', 'queued', 'deleting'].includes(v.status)) ? 3000 : false),
  });
  const upload = useMutation({
    mutationFn: ({ fields, file }) => uploadVideo(token, fields, file),
    onSuccess: invalidate,
  });
  const importConfig = useQuery({
    queryKey: ['urlImportConfig', token], queryFn: ({ signal }) => urlImportConfig(token, signal), enabled: Boolean(token),
  });
  const urlImport = useMutation({
    mutationFn: (fields) => importVideo(token, fields),
    onSuccess: invalidate,
  });
  const remove = useMutation({
    mutationFn: (id) => deleteVideo(token, id),
    onSuccess: invalidate,
  });
  return { token, filters, setFilters, videos, upload, remove, importConfig, urlImport };
}
