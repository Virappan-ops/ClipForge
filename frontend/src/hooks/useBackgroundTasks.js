import { useQuery } from '@tanstack/react-query';
import { useSession } from '../services/session.js';
import { tasksApi } from '../services/tasks.js';

export function tasksRefetchInterval(query) {
  return (query.state.data?.activeCount ?? 0) > 0 ? 3000 : 15000;
}

export function useBackgroundTasks() {
  const token = useSession(state => state.token);
  const userId = useSession(state => state.user?.id);
  const enabled = Boolean(token && userId);

  return useQuery({
    queryKey: ['background-tasks', userId, token],
    enabled,
    queryFn: ({ signal }) => tasksApi(token, signal).list(),
    refetchInterval: tasksRefetchInterval,
    refetchOnWindowFocus: true,
    retry: 1,
  });
}
