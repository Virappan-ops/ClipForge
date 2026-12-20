import { useEffect, useRef } from 'react';
import { signIn, authRequest } from '../services/session.js';

let library;
export function loadGoogleLibrary() {
  library ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = resolve;
    script.onerror = () => { library = undefined; script.remove(); reject(new Error('Google Sign-In is unavailable.')); };
    document.head.append(script);
  });
  return library;
}
export default function GoogleLogin({ onError }) {
  const box = useRef(null);
  useEffect(() => {
    const clientId = import.meta.env.VITE_GOOGLE_LOGIN_CLIENT_ID;
    if (!clientId) return;
    let active = true;
    async function init() {
      await loadGoogleLibrary();
      if (!active) return;
      const { nonce } = await authRequest('google/challenge');
      if (!active) return;
      const identity = window.google.accounts.id;
      identity.initialize({ client_id: clientId, nonce, callback: async ({ credential }) => {
        if (!active) return;
        try {
          await signIn('google', { credential });
        } catch (error) { if (active) { onError(error.message); init().catch(e => onError(e.message)); } }
      } });
      box.current.replaceChildren();
      identity.renderButton(box.current, { theme: 'outline', size: 'large' });
    }
    init().catch(error => { if (active) onError(error.message); });
    return () => { active = false; };
  }, [onError]);
  return <div ref={box}/>;
}
