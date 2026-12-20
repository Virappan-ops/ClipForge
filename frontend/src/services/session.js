import { create } from 'zustand';

const origin = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';
export async function authRequest(action, body, token, signal) {
  const multipart = body instanceof FormData;
  const response = await fetch(new URL('/api/auth/' + action, origin), {
    method: 'POST', signal, credentials: 'include', headers: { ...(!multipart && {'Content-Type': 'application/json'}), ...(token && {Authorization:'Bearer '+token}) },
    body: multipart ? body : JSON.stringify(body || {}),
  });
  if (response.status === 204) return;
  const result = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(result?.error?.message || 'Authentication failed (' + response.status + ')'), { status: response.status, code: result?.error?.code });
  if (!result) throw new Error('Invalid authentication response');
  return result;
}
export const useSession = create(() => ({ token: '', user: null, status: 'loading' }));
let refresh;
async function exclusive(action) {
  return navigator.locks ? navigator.locks.request('clipforge-session', action) : action();
}
const avatarCache = new Map();
const avatarInflight = new Map();
let avatarEpoch = 0;

function revokeEntry(entry) {
  if (entry?.url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(entry.url);
  }
}

export function syncAvatarCache(user) {
  if (!user?.id) {
    clearAvatarCache();
    return;
  }
  for (const [cacheKey, entry] of avatarCache) {
    if (entry.userId !== user.id || entry.key !== user.customAvatar) {
      revokeEntry(entry);
      avatarCache.delete(cacheKey);
    }
  }
}

export function clearAvatarCache() {
  avatarEpoch += 1;
  avatarInflight.clear();
  for (const [cacheKey, entry] of avatarCache) {
    revokeEntry(entry);
    avatarCache.delete(cacheKey);
  }
}

const notices = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('clipforge-auth') : null;
if (notices) notices.onmessage = () => {
  clearAvatarCache();
  useSession.setState({ token: '', user: null, status: 'loading' });
  void restore();
};
export async function signIn(action, body) {
  return exclusive(async () => {
    const result = await authRequest(action, body);
    if (action === 'login' && result.challengeId) return { challengeId:result.challengeId };
    acceptSession(result);
    notices?.postMessage('session-changed');
  });
}
export function acceptSession(session) {
  syncAvatarCache(session.user);
  useSession.setState({ token: session.accessToken, user: session.user, status: 'ready' });
}
export function restore() {
  refresh ??= exclusive(async () => {
    try { acceptSession(await authRequest('refresh')); }
    catch (error) {
      clearAvatarCache();
      useSession.setState({ token: '', user: null, status: error.status === 401 ? 'guest' : 'error' });
    }
  }).finally(() => { refresh = null; });
  return refresh;
}
export function avatarImage(key,token,signal) {
  return fetch(new URL('/api/auth/account/avatar/'+encodeURIComponent(key),origin),{
    signal, headers:{Authorization:'Bearer '+token}, redirect:'error',
  }).then(response=>{
    if (!response.ok) throw Object.assign(new Error('Profile picture unavailable'), { status: response.status });
    return response.blob();
  });
}

export function loadAvatarUrl(userId, key, token) {
  if (!userId || !key || !token) return Promise.resolve('');
  const cacheKey = `${userId}:${key}`;
  const existing = avatarCache.get(cacheKey);
  if (existing) return Promise.resolve(existing.url);
  const inflight = avatarInflight.get(cacheKey);
  if (inflight) return inflight;
  const epoch = avatarEpoch;
  const request = avatarImage(key, token)
    .then((blob) => {
      if (epoch !== avatarEpoch) return '';
      const activeUser = useSession.getState().user;
      if (activeUser && (activeUser.id !== userId || activeUser.customAvatar !== key)) {
        return '';
      }
      for (const [k, entry] of avatarCache) {
        if (entry.userId === userId && k !== cacheKey) {
          revokeEntry(entry);
          avatarCache.delete(k);
        }
      }
      const url = URL.createObjectURL(blob);
      avatarCache.set(cacheKey, { userId, key, url });
      return url;
    })
    .finally(() => {
      avatarInflight.delete(cacheKey);
    });
  avatarInflight.set(cacheKey, request);
  return request;
}

export async function logout(all = false) {
  await exclusive(async () => {
    if (!all) {
      await authRequest('logout');
    } else {
      const requestAll = () => authRequest('account/logout-all', undefined, useSession.getState().token);
      try {
        await requestAll();
      } catch (error) {
        if (error.status !== 401) throw error;
        let session;
        try { session = await authRequest('refresh'); }
        catch (failure) {
          if (failure.status === 401) {
            clearAvatarCache();
            useSession.setState({ token: '', user: null, status: 'guest' });
          }
          throw failure;
        }
        acceptSession(session);
        await requestAll();
      }
    }
    clearAvatarCache();
    notices?.postMessage('session-changed');
    useSession.setState({ token: '', user: null, status: 'guest' });
  });
}

export async function deleteAccount(body) {
  const ownerId = useSession.getState().user?.id;
  const signal = AbortSignal.timeout(60000);
  async function submit() {
    if (!ownerId || ownerId !== useSession.getState().user?.id) throw new Error('Session changed. Review the signed-in account.');
    const request = () => authRequest('account/delete', body, useSession.getState().token, signal);
    let outcome;
    try { outcome = await request(); }
    catch (error) {
      if (error.status !== 401 || error.code !== 'UNAUTHORIZED') throw error;
      // Refresh directly within the session lock. restore() acquires that same lock.
      let session;
      try { session = await authRequest('refresh', {}, undefined, signal); }
      catch (failure) {
        if (failure.status === 401) {
          clearAvatarCache();
          useSession.setState({token:'',user:null,status:'guest'});
        }
        throw failure;
      }
      acceptSession(session);
      if (session.user.id !== ownerId) throw new Error('Session changed. Review the signed-in account.', {cause:error});
      outcome = await request();
    }
    if (outcome !== undefined && outcome?.status !== 'deleting') throw new Error('Unexpected account deletion response');
    if (typeof localStorage !== 'undefined') {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('clipforge.brandTemplate.')) localStorage.removeItem(key);
      }
    }
    clearAvatarCache();
    notices?.postMessage('session-changed');
    useSession.setState({ token: '', user: null, status: 'guest' });
    return outcome?.status ?? 'deleted';
  }
  try {
    return await (navigator.locks ? navigator.locks.request('clipforge-session',{signal},submit) : submit());
  } catch (error) {
    if (signal.aborted) throw new Error('Deletion status could not be confirmed. Check your session before retrying.', {cause:error});
    throw error;
  }
}

export async function accountRequest(action,body) {
  const {token,user}=useSession.getState();
  try {
    const result=await authRequest('account/'+action,body,token);
    if(action==='password' && useSession.getState().user?.id===user?.id) await restore();
    return result;
  } catch(error) {
    if(error.status===401 && useSession.getState().token===token) await restore();
    throw error;
  }
}
