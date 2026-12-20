import { useCallback, useEffect, useRef, useState } from 'react';
import { videoMediaApi } from '../services/videoStream.js';

export function useVideoStream(videoId, token, enabled = true, api = videoMediaApi) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState({});
  const recoveryCountRef = useRef(0);
  const identity = JSON.stringify([videoId, token, enabled, attempt]);

  useEffect(() => {
    recoveryCountRef.current = 0;
  }, [videoId, token, enabled]);

  useEffect(() => {
    if (!enabled || !videoId || !token) return undefined;

    let active = true;
    const controller = new AbortController();
    let renewTimer;
    let activeTicket = '';

    async function start() {
      try {
        const issued = await api.issueStreamTicket(videoId, token, controller.signal);
        if (!active || controller.signal.aborted) {
          if (issued?.ticket) void api.revokeStreamTicket(videoId, token, issued.ticket);
          return;
        }
        activeTicket = issued.ticket;
        const url = api.streamUrl(videoId, issued.ticket);
        setState({ identity, url, ticket: issued.ticket });

        const scheduleRenew = (ttlSeconds) => {
          const delayMs = Math.max(15_000, Math.floor((Number(ttlSeconds || 300) * 1000) / 2));
          renewTimer = setTimeout(async () => {
            if (!active || controller.signal.aborted || !activeTicket) return;
            try {
              const renewed = await api.renewStreamTicket(videoId, token, activeTicket, controller.signal);
              if (active && !controller.signal.aborted) {
                scheduleRenew(renewed?.expiresIn ?? ttlSeconds);
              }
            } catch (error) {
              if (!active || controller.signal.aborted) return;
              if (error?.status === 401 || error?.code === 'PLAYBACK_TICKET_EXPIRED') {
                setAttempt((prev) => prev + 1);
              } else {
                scheduleRenew(30);
              }
            }
          }, delayMs);
        };
        scheduleRenew(issued.expiresIn);
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        setState({ identity, error });
      }
    }

    void start();
    return () => {
      active = false;
      clearTimeout(renewTimer);
      controller.abort();
      if (activeTicket) {
        const toRevoke = activeTicket;
        activeTicket = '';
        void api.revokeStreamTicket(videoId, token, toRevoke);
      }
    };
  }, [videoId, token, enabled, identity, api]);

  const current = enabled && videoId && token && state.identity === identity ? state : {};
  const retry = useCallback(() => {
    recoveryCountRef.current = 0;
    setAttempt((prev) => prev + 1);
  }, []);
  const recover = useCallback(() => {
    if (recoveryCountRef.current >= 2) return false;
    recoveryCountRef.current += 1;
    setAttempt((prev) => prev + 1);
    return true;
  }, []);

  return {
    url: current.url,
    error: current.error,
    pending: Boolean(enabled && videoId && token && !current.url && !current.error),
    retry,
    recover,
  };
}
