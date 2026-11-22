import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { analyticsApi } from '../services/analytics.js';
import { socialApi } from '../services/social.js';

export function useAnalytics(token,id) {
  const client = useQueryClient();
  const key = ['analytics',token,id];
  const api = analyticsApi(token);
  const accounts = useQuery({queryKey:['analytics-accounts',token],enabled:Boolean(token),
    queryFn:({signal})=>socialApi(token,signal).accounts()});
  const report = useQuery({queryKey:key,enabled:Boolean(token&&id),queryFn:({signal})=>api.report(id,signal),
    refetchInterval:10000});
  const action = useMutation({
    mutationFn:({type,id:target})=>api[type](target),
    onSuccess:async(data,{type})=>{
      if (type==='consent') window.location.assign(data.url);
      else await client.invalidateQueries({queryKey:key});
    },
  });
  return {accounts,report,action};
}
