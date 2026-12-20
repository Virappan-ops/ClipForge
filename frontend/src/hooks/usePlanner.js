import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { socialApi } from '../services/social.js';

export function plannerDays(anchor, mode) {
  const first = new Date(anchor.getFullYear(),anchor.getMonth(),mode==='month' ? 1 : anchor.getDate());
  first.setDate(first.getDate()-first.getDay());
  return Array.from({length:mode==='month' ? 42 : 7},(_,i) =>
    new Date(first.getFullYear(),first.getMonth(),first.getDate()+i));
}

export function usePlanner(token,days,page,shortId) {
  const client = useQueryClient();
  const from = days[0].toISOString();
  const last = days.at(-1);
  const to = new Date(last.getFullYear(),last.getMonth(),last.getDate()+1).toISOString();
  const query = (name,load,parts=[],enabled=true) => ({
    queryKey:['planner',token,name,...parts],enabled:Boolean(token)&&enabled,
    queryFn:({signal}) => load(socialApi(token,signal)),
  });
  const shorts = useQuery(query('shorts',api=>api.shorts()));
  const accounts = useQuery(query('accounts',api=>api.accounts()));
  const calendar = useQuery({...query('calendar',api=>api.calendar(from,to,page),[from,to,page]),refetchInterval:5000});
  const attribution = useQuery(query('attribution',api=>api.preflight(shortId),[shortId],Boolean(shortId)));
  const schedule = useMutation({mutationFn:input=>socialApi(token).upload(input),
    onSuccess:()=>client.invalidateQueries({queryKey:['planner',token,'calendar']})});
  const batchSchedule = useMutation({mutationFn:input=>socialApi(token).batchSchedule(input),
    onSuccess:()=>{
      void client.invalidateQueries({queryKey:['planner',token,'calendar']});
      void client.invalidateQueries({queryKey:['shorts-social-posts']});
    }});
  const updatePost = useMutation({mutationFn:({id,...body})=>socialApi(token).updatePost(id,body),
    onSuccess:()=>{
      void client.invalidateQueries({queryKey:['planner',token,'calendar']});
      void client.invalidateQueries({queryKey:['shorts-social-posts']});
    }});
  const cancelPost = useMutation({mutationFn:id=>socialApi(token).cancelPost(id),
    onSuccess:()=>{
      void client.invalidateQueries({queryKey:['planner',token,'calendar']});
      void client.invalidateQueries({queryKey:['shorts-social-posts']});
      void client.invalidateQueries({queryKey:['background-tasks']});
    }});
  return {shorts,accounts,calendar,attribution,schedule,batchSchedule,updatePost,cancelPost};
}
