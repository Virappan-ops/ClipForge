import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { publishStream, socialApi } from '../services/social.js';

export function useSocialHub(token,shortId) {
  const queryClient = useQueryClient();
  const [accounts,setAccounts] = useState([]);
  const [shorts,setShorts] = useState([]);
  const [posts,setPosts] = useState([]);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [manifest,setManifest] = useState(null);
  const [preflight,setPreflight] = useState(null);

  useEffect(() => {
    if (!token) return;
    const abort = new AbortController();
    const api = socialApi(token,abort.signal);
    let stream,timer;
    async function connect() {
      try {
        const result = await api.posts();
        if (abort.signal.aborted) return;
        setPosts(result.posts);
        const {ticket} = await api.ticket();
        if (abort.signal.aborted) return;
        stream = publishStream(ticket);
        stream.addEventListener('publish',event => setPosts(JSON.parse(event.data)));
        const reconnect = () => {
          stream.close();
          clearTimeout(timer);
          if (!abort.signal.aborted) timer=setTimeout(connect,4000);
        };
        stream.onerror = reconnect;
        stream.addEventListener('unavailable',reconnect);
      } catch {
        if (!abort.signal.aborted) timer=setTimeout(connect,4000);
      }
    }
    Promise.all([api.accounts(),api.shorts()]).then(([channels,files]) => {
      if (!abort.signal.aborted) {
        setAccounts(channels.accounts);
        setShorts(files.shorts.filter(short => short.status==='ready'));
      }
    }).catch(reason => { if (!abort.signal.aborted) setError(reason.message); });
    void connect();
    return () => { abort.abort();clearTimeout(timer);stream?.close(); };
  },[token]);

  useEffect(() => {
    if (!shortId) return;
    const abort = new AbortController();
    socialApi(token,abort.signal).readiness(shortId).then(result => {
      if (!abort.signal.aborted) setPreflight({
        shortId,
        ...result,
        ...(result.blockers?.length ? { error: result.blockers[0] } : {}),
      });
    }).catch(reason => {
      if (!abort.signal.aborted) setPreflight({shortId,error:reason.message});
    });
    return () => abort.abort();
  },[token,shortId]);

  async function act(action,...args) {
    if (busy) return;
    const api = socialApi(token);
    setBusy(true);setError('');
    try {
      if (action==='connect') {
        window.location.assign((await api.connect()).url);
        return;
      }
      if (action==='disconnect') {
        const {revoked} = await api.disconnect(...args);
        setAccounts((await api.accounts()).accounts);
        if (!revoked) setError('Disconnected locally. Check YouTube account access to confirm revocation.');
      } else if (action==='manifest') {
        const [id,input] = args;
        setManifest({id,input,...await api.package(id,'manifest',input)});
      } else if (action==='file') {
        const [part] = args;
        const blob = await api.package(manifest.id,part,manifest.input);
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href=url;anchor.download=part;anchor.click();
        setTimeout(() => URL.revokeObjectURL(url),1000);
      } else {
        const {post} = await api[action](...args);
        setPosts(current => [post,...current.filter(row => row.id!==post.id)]);
        void queryClient.invalidateQueries({ queryKey: ['background-tasks'] });
      }
    } catch (reason) { setError(reason.message); }
    finally { setBusy(false); }
  }

  return {accounts,shorts,posts,error,busy,manifest,preflight:preflight?.shortId===shortId ? preflight : null,act};
}
