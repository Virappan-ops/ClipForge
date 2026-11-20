import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { login } from '../../services/videos.js';
import { useShorts, useShortFile } from '../../hooks/useShorts.js';
import ShortCard from '../../components/shorts/ShortCard.jsx';

export default function ShortsPage() {
  const [token, setToken] = useState('');
  const [selected, select] = useState(null);
  const signIn = useMutation({ mutationFn: ({ email, password }) => login(email, password),
    onSuccess: data => setToken(data.accessToken) });
  const { list, change } = useShorts(token);
  const file = useShortFile(token, selected);
  return <main className="mx-auto grid max-w-5xl gap-4 px-6 py-10">
    <header className="flex justify-between"><h1 className="text-3xl font-semibold">Shorts Manager</h1>
      <Link to="/ai-studio">AI Studio</Link></header>
    {!token && <form className="flex flex-wrap gap-2" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      signIn.mutate({ email: data.get('email'), password: data.get('password') });
    }}>
      <label>Email <input name="email" type="email" required /></label>
      <label>Password <input name="password" type="password" required /></label>
      <button disabled={signIn.isPending}>Sign in</button>
    </form>}
    {[signIn.error, list.error, change.error].filter(Boolean).map((error,i) => <p key={i} role="alert">{error.message}</p>)}
    {token && list.isPending && <p role="status">Loading Shorts…</p>}
    {list.data?.shorts.length === 0 && <p>No Shorts yet. Create one from a confirmed Moment in AI Studio.</p>}
    {list.data?.shorts.map(short => <ShortCard key={short.id} short={short} selected={selected === short.id}
      select={select} file={file} busy={change.isPending} change={change.mutate} />)}
  </main>;
}

