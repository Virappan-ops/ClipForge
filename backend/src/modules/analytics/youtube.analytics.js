import { HttpError } from '../../utils/httpError.js';

export const pacificDate = date => new Intl.DateTimeFormat('en-CA',{
  timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit',
}).format(date);

const fields = {views:'views',averageViewDuration:'avgViewDuration',
  averageViewPercentage:'avgViewPct',subscribersGained:'subsGained'};

export function analyticsClient(fetchImpl=fetch) {
  return async (token,remoteId,startDate,endDate) => {
    const query = new URLSearchParams({ids:'channel==MINE',filters:'video=='+remoteId,startDate,endDate,
      metrics:Object.keys(fields).join(',')});
    async function report(params) {
      let response;
      try {
        response = await fetchImpl('https://youtubeanalytics.googleapis.com/v2/reports?'+params,{
          headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(12000),
        });
      } catch { throw new HttpError(503,'ANALYTICS_TEMPORARY','Analytics request interrupted'); }
      if (!response.ok) {
        const body = await response.json().catch(()=>null);
        const reason = body?.error?.errors?.[0]?.reason;
        if (response.status===429 || ['quotaExceeded','dailyLimitExceeded','rateLimitExceeded',
          'userRateLimitExceeded'].includes(reason)) {
          const retry = response.headers.get('Retry-After');
          const seconds = Number(retry);
          const delay = retry && Number.isFinite(seconds) ? seconds*1000 : Date.parse(retry)-Date.now();
          throw new HttpError(429,'ANALYTICS_QUOTA','Analytics quota or rate limit reached',
            {retryMs:Number.isFinite(delay) ? Math.max(0,delay) : 0});
        }
        if (response.status===401) throw new HttpError(409,'RECONNECT_REQUIRED','Reconnect YouTube authorization');
        if (response.status>=500) throw new HttpError(503,'ANALYTICS_TEMPORARY','Analytics temporarily unavailable');
        throw new HttpError(422,'ANALYTICS_UNAVAILABLE','YouTube rejected the report request');
      }
      return response.json();
    }
    const total = await report(query);
    const values = total.rows?.[0];
    if (!values) return {availability:'unavailable'};
    const metrics = Object.fromEntries((total.columnHeaders ?? []).flatMap(({name},index)=>
      Object.hasOwn(fields,name) && Number.isFinite(values[index]) ? [[fields[name],values[index]]] : []));
    if (!Object.keys(metrics).length) return {availability:'unavailable'};
    query.set('dimensions','day');
    query.set('sort','-day');
    query.set('maxResults','1');
    const daily = await report(query);
    const index = daily.columnHeaders?.findIndex(column=>column.name==='day');
    const lastDay = daily.rows?.[0]?.[index];
    return {availability:'available',...metrics,
      ...(/^\d{4}-\d{2}-\d{2}$/.test(lastDay ?? '') && {availableThrough:lastDay})};
  };
}
