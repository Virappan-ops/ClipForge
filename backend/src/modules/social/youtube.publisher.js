import { HttpError } from '../../utils/httpError.js';
import { exchangeCode, refreshToken, scope } from './youtube.oauth.js';

const endpoint = 'https://www.googleapis.com/youtube/v3/';
export const unknown = () => new HttpError(409,'REMOTE_OUTCOME_UNKNOWN','YouTube outcome is uncertain. Review the channel before retrying.');
export const transient = () => new HttpError(503,'YOUTUBE_TEMPORARY','YouTube is temporarily unavailable');
const remoteId = id => typeof id==='string' && /^[\w-]{11}$/.test(id);
const retryable = status => [408,429,500,502,503,504].includes(status);
const safeStatus = ['privacyStatus','license','embeddable','publicStatsViewable','selfDeclaredMadeForKids','containsSyntheticMedia','publishAt'];

function resumableUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw unknown(); }
  if (url.origin !== 'https://www.googleapis.com' || url.pathname !== '/upload/youtube/v3/videos' ||
      url.username || url.password || url.hash || !url.searchParams.has('upload_id')) throw unknown();
  return url.href;
}

function uploadResult(video) {
  if (!remoteId(video?.id)) throw unknown();
  return { id:video.id, privacy:video.status?.privacyStatus, channelId:video.snippet?.channelId };
}

async function reject(response) {
  let reason;
  try { reason = (await response.json()).error?.errors?.[0]?.reason; } catch { /* Use a generic error. */ }
  if (['quotaExceeded','dailyLimitExceeded','uploadLimitExceeded'].includes(reason)) {
    throw new HttpError(429,'YOUTUBE_QUOTA','YouTube quota or upload limit reached');
  }
  if (response.status === 401) throw new HttpError(409,'RECONNECT_REQUIRED','Reconnect YouTube authorization');
  if (retryable(response.status) || ['rateLimitExceeded','userRateLimitExceeded'].includes(reason)) throw transient();
  throw new HttpError(422,'YOUTUBE_REJECTED','YouTube rejected the request. Review channel settings and policy restrictions.');
}

export function createYouTube(fetchImpl=fetch) {
  async function send(url,token,options={},signal) {
    return fetchImpl(url,{
      ...options,redirect:'manual',
      signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000),
      headers:{Authorization:'Bearer '+token,...options.headers},
    });
  }
  const json = {'Content-Type':'application/json'};
  async function read(resource,token,signal) {
    let response;
    try { response = await send(endpoint+resource,token,{},signal); }
    catch { throw transient(); }
    if (!response.ok) await reject(response);
    return response.json();
  }
  async function transfer(url,token,headers,body,signal,final) {
    let response;
    try { response = await send(resumableUrl(url),token,{method:'PUT',headers,body},signal); }
    catch (error) {
      if (error.code==='REMOTE_OUTCOME_UNKNOWN' || final) throw unknown();
      throw transient();
    }
    if ([200,201].includes(response.status)) {
      try { return { video:uploadResult(await response.json()) }; } catch { throw unknown(); }
    }
    if (response.status===308) {
      const range = response.headers.get('Range');
      const match = /^bytes=0-(\d+)$/.exec(range ?? '');
      if (range && !match) throw unknown();
      const next = match ? Number(match[1])+1 : 0;
      if (!Number.isSafeInteger(next)) throw unknown();
      return { next };
    }
    if ([404,410].includes(response.status) || (final && retryable(response.status))) throw unknown();
    await reject(response);
  }
  return {
    platform:'youtube',requiredScopes:[scope],
    connect:(code,verifier) => exchangeCode(code,verifier,fetchImpl),
    refresh:refresh => refreshToken(refresh,fetchImpl),
    async channel(token) {
      const data = await read('channels?part=id,snippet&mine=true',token);
      if (data.items?.length !== 1 || !/^UC[\w-]{22}$/.test(data.items[0].id)) {
        throw new HttpError(422,'CHANNEL_UNAVAILABLE','Choose a YouTube account with one accessible channel');
      }
      return {externalId:data.items[0].id,displayName:String(data.items[0].snippet?.title ?? 'YouTube').slice(0,150)};
    },
    validate(post) {
      return {snippet:{title:post.title,description:post.description,tags:post.hashtags,categoryId:'20'},
        status:{privacyStatus:'private',selfDeclaredMadeForKids:post.madeForKids,
          containsSyntheticMedia:post.synthetic},paidProductPlacementDetails:{hasPaidProductPlacement:post.paidPromotion}};
    },
    async begin(post,token,length,signal) {
      let response;
      try {
        response = await send('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&notifySubscribers=false&part=snippet,status,paidProductPlacementDetails',
          token,{method:'POST',headers:{...json,'X-Upload-Content-Length':String(length),'X-Upload-Content-Type':'video/mp4'},
            body:JSON.stringify(this.validate(post))},signal);
      } catch { throw unknown(); }
      if (!response.ok && ![400,401,403].includes(response.status)) throw unknown();
      if (!response.ok) await reject(response);
      return resumableUrl(response.headers.get('Location'));
    },
    // A missing Range on 308 means that YouTube has confirmed zero bytes.
    probe:(url,token,length,signal) => transfer(url,token,{'Content-Length':'0','Content-Range':'bytes */'+length},
      Buffer.alloc(0),signal,false),
    publish:(url,token,{offset,bytes,length},signal) => transfer(url,token,{
      'Content-Length':String(bytes.length),'Content-Type':'video/mp4',
      'Content-Range':'bytes '+offset+'-'+(offset+bytes.length-1)+'/'+length,
    },bytes,signal,offset+bytes.length===length),
    async getStatus(id,token,signal) {
      if (!remoteId(id)) throw unknown();
      const data = await read('videos?part=status,snippet&id='+id,token,signal);
      const video = data.items?.find(item => item.id===id);
      if (!video) throw unknown();
      return video;
    },
    async updateVisibility(video,token,publishAt,signal) {
      const status = Object.fromEntries(safeStatus.filter(field => video.status[field] !== undefined)
        .map(field => [field,video.status[field]]));
      let response;
      delete status.publishAt;
      Object.assign(status,publishAt ? {privacyStatus:'private',publishAt} : {privacyStatus:'public'});
      try {
        response = await send(endpoint+'videos?part=status',token,
          {method:'PUT',headers:json,body:JSON.stringify({id:video.id,status})},signal);
      } catch { throw unknown(); }
      if (retryable(response.status)) throw unknown();
      if (!response.ok) await reject(response);
      try { return await response.json(); } catch { throw unknown(); }
    },
  };
}
