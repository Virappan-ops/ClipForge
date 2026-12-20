import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from '../../utils/httpError.js';
import { ticketRedis } from '../events/events.tickets.js';

export const scope = 'https://www.googleapis.com/auth/youtube.force-ssl';
export const analyticsScopes = [scope,'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly'];
export const cookieName = 'youtubeConnect';
export const cookieOptions = { path:'/api/social/callback/youtube',httpOnly:true,
  sameSite:'lax',secure:process.env.NODE_ENV==='production' };
const oauthError = () => new HttpError(400,'OAUTH_STATE','YouTube connection expired or could not be verified');
const hash = value => createHash('sha256').update(value).digest('base64url');
const nonce = () => randomBytes(32).toString('base64url');
const validNonce = value => typeof value==='string' && /^[a-zA-Z0-9_-]{43}$/.test(value);

export function validateRedirect(value, production = process.env.NODE_ENV === 'production') {
  let url;
  try { url = new URL(value); } catch { /* rejected below */ }
  if (!url || !['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/api/social/callback/youtube' || (production && url.protocol !== 'https:')) {
    throw new HttpError(503,'SOCIAL_UNCONFIGURED','Configure the exact YouTube callback path using HTTPS in production');
  }
  return value;
}

export function googleConfig() {
  const { GOOGLE_CLIENT_ID:client_id,GOOGLE_CLIENT_SECRET:client_secret,GOOGLE_REDIRECT_URI:redirect_uri } = process.env;
  if (!client_id || !client_secret || !redirect_uri) {
    throw new HttpError(503,'SOCIAL_UNCONFIGURED','YouTube connection has not been configured');
  }
  return {client_id,client_secret,redirect_uri:validateRedirect(redirect_uri)};
}

export async function beginOAuth(userId,{store,config=googleConfig(),analytics}={}) {
  store ??= await ticketRedis();
  const state = nonce(), browser = nonce(), verifier = nonce();
  const key = 'youtube-oauth:'+hash(state)+':'+hash(browser);
  const stored = await store.set(key,JSON.stringify({userId:String(userId),verifier,
    ...(analytics && {analytics})}),{EX:300,NX:true});
  if (stored !== 'OK') throw oauthError();
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({client_id:config.client_id,redirect_uri:config.redirect_uri,
    response_type:'code',scope,state,code_challenge:hash(verifier),code_challenge_method:'S256',
    access_type:'offline',prompt:'consent'});
  if (analytics) {
    url.searchParams.set('scope',analyticsScopes.join(' '));
    url.searchParams.set('include_granted_scopes','true');
  }
  return {url:url.href,browser,state};
}

export async function consumeOAuth(state,browser,{store}={}) {
  if (!validNonce(state) || !validNonce(browser)) throw oauthError();
  store ??= await ticketRedis();
  const data = await store.getDel('youtube-oauth:'+hash(state)+':'+hash(browser));
  if (!data) throw oauthError();
  return JSON.parse(data);
}

async function tokenRequest(fields,fetchImpl) {
  try {
    const response = await fetchImpl('https://oauth2.googleapis.com/token',{
      method:'POST',body:new URLSearchParams(fields),redirect:'error',signal:AbortSignal.timeout(12000),
    });
    if (response.status===400 || response.status===401) throw new HttpError(409,'RECONNECT_REQUIRED','Reconnect YouTube authorization');
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (typeof data.access_token !== 'string' || !Number.isFinite(data.expires_in)) throw new Error();
    return data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503,'TOKEN_REFRESH_FAILED','YouTube authorization is temporarily unavailable');
  }
}

export function exchangeCode(code,verifier,fetchImpl=fetch,config=googleConfig()) {
  return tokenRequest({...config,grant_type:'authorization_code',code,code_verifier:verifier},fetchImpl);
}
export function refreshToken(refresh_token,fetchImpl=fetch,config=googleConfig()) {
  const {client_id,client_secret} = config;
  return tokenRequest({client_id,client_secret,grant_type:'refresh_token',refresh_token},fetchImpl);
}
export async function revokeToken(token,fetchImpl=fetch) {
  try {
    const response = await fetchImpl('https://oauth2.googleapis.com/revoke',{
      method:'POST',body:new URLSearchParams({token}),redirect:'error',signal:AbortSignal.timeout(12000),
    });
    return response.ok;
  } catch { return false; }
}
