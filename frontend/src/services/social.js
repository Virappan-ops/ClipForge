import { readLimitedBlob } from './aiStudio.js';

const base = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';
export function postTimes(post) {
  return [
    {label:'Private upload time', time:post.uploadAt},
    {label:'Public release time', time:post.scheduledAt},
  ].filter(({time}) => time);
}
export const checks = {rights:'I have permission to publish this source.',
  channel:'I verified the destination channel.',metadata:'I reviewed the title, description and required attribution.',
  audience:'I reviewed the audience setting.',disclosures:'I reviewed paid promotion and synthetic-content disclosures.'};

export function socialApi(token,signal,fetchImpl=fetch) {
  async function request(path,{method='GET',body,blob}={}) {
    const response = await fetchImpl(new URL('/api'+path,base),{
      method,signal,credentials:'include',redirect:'error',
      headers:{Authorization:'Bearer '+token,...(body && {'Content-Type':'application/json'})},
      body:body && JSON.stringify(body),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error?.message ?? 'Social Hub request failed ('+response.status+')');
    }
    return blob ? readLimitedBlob(response,signal,'File exceeds the 128 MiB browser download limit') : response.json();
  }
  const get = suffix => request('/social'+suffix);
  return {
    accounts:() => get('/accounts'),posts:() => get('/posts'),
    calendar:(from,to,page=0) => get('/posts?'+new URLSearchParams({from,to,page})),
    shorts:() => request('/shorts'),
    preflight:id => get('/shorts/'+encodeURIComponent(id)+'/preflight'),
    readiness:id => get('/shorts/'+encodeURIComponent(id)+'/readiness'),
    connect:() => request('/social/connect/youtube',{method:'POST'}),
    disconnect:id => request('/social/accounts/'+encodeURIComponent(id),{method:'DELETE'}),
    upload:body => request('/social/posts',{method:'POST',body}),
    batchSchedule:body => request('/social/posts/batch',{method:'POST',body}),
    updatePost:(id,body) => request('/social/posts/'+encodeURIComponent(id),{method:'PATCH',body}),
    cancelPost:id => request('/social/posts/'+encodeURIComponent(id)+'/cancel',{method:'POST'}),
    retry:id => request('/social/posts/'+encodeURIComponent(id)+'/retry',{method:'POST'}),
    visibility:(id,body) => request('/social/posts/'+encodeURIComponent(id)+'/visibility',{method:'POST',body}),
    reconcile:id => request('/social/posts/'+encodeURIComponent(id)+'/reconcile',{method:'POST'}),
    package:(id,part,body) => request('/social/shorts/'+encodeURIComponent(id)+'/package/'+encodeURIComponent(part),
      {method:'POST',body,blob:part!=='manifest'}),
    ticket:() => request('/events/ticket',{method:'POST'}),
  };
}

export function publishStream(ticket) {
  const url = new URL('/api/events',base);
  url.searchParams.set('ticket',ticket);
  url.searchParams.set('publish','1');
  return new EventSource(url);
}
