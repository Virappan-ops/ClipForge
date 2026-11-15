import { useQuery } from '@tanstack/react-query';
import { fetchHealth } from '../services/health.js';

export function useHealth() {
  return useQuery({
    queryKey: ['health'],
    queryFn: fetchHealth,
    refetchInterval: 10000,
  });
}
