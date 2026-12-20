import { useSession } from '../services/session.js';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { dashboardActivity, dashboardSummary, eventStream, eventTicket } from '../services/dashboard.js';

export function useDashboard() {
  const token = useSession(state => state.token);
  const [jobs, setJobs] = useState([]);
  const [hasStreamSnapshot, setHasStreamSnapshot] = useState(false);
  const [streamError, setStreamError] = useState('');
  const summary = useQuery({ queryKey: ['dashboard-summary', token],
    queryFn: () => dashboardSummary(token), enabled: Boolean(token), refetchInterval: 2000 });
  const activity = useQuery({ queryKey: ['dashboard-activity', token],
    queryFn: () => dashboardActivity(token), enabled: Boolean(token) });

  useEffect(() => {
    if (!token) return undefined;
    let closed = false;
    let source;
    let retry;
    async function connect() {
      try {
        const { ticket } = await eventTicket(token);
        if (closed) return;
        source = eventStream(ticket);
        source.addEventListener('jobs', (event) => {
          setJobs(JSON.parse(event.data));
          setHasStreamSnapshot(true);
          setStreamError('');
        });
        source.addEventListener('unavailable', () => setStreamError('Progress temporarily unavailable'));
        source.onerror = () => {
          source.close();
          if (!closed) {
            setStreamError('Reconnecting to progress…');
            retry = setTimeout(() => { void connect(); }, 2000);
          }
        };
      } catch {
        if (!closed) {
          setStreamError('Progress temporarily unavailable');
          retry = setTimeout(() => { void connect(); }, 2000);
        }
      }
    }
    void connect();
    return () => { closed = true; clearTimeout(retry); source?.close(); };
  }, [token]);


  const visibleJobs = streamError || !hasStreamSnapshot ? summary.data?.queue || jobs : jobs;
  return { token, summary, activity, jobs: visibleJobs, queueKnown: hasStreamSnapshot || Boolean(summary.data), streamError };
}
