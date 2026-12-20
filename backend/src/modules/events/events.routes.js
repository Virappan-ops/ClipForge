import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { User } from '../../models/user.js';
import { activeAccount } from '../../services/accountLifecycle.js';
import { listIngestProgress } from '../../services/ingestProgressView.js';
import { consumeEventTicket, issueEventTicket } from './events.tickets.js';

import { renderStatus } from '../edits/edits.render.js';
import { HttpError } from '../../utils/httpError.js';
import { listPosts } from '../social/social.routes.js';

async function verifyActiveEventSession(userId, sessionVersion) {
  const user = await User.findOne({ _id: userId, ...activeAccount }).select('sessionVersion').lean();
  return Boolean(user && (user.sessionVersion ?? 0) === sessionVersion);
}

export function createEventsRouter({ pollMs = 2000 } = {}) {
  const router = Router();

  router.post('/ticket', requireAuth, async (request, response) => {
    response.set('Cache-Control', 'no-store');
    const ticket = await issueEventTicket(request.user._id, request.user.sessionVersion ?? 0);
    response.json({ ticket, expiresIn: 60 });
  });

  router.get('/', async (request, response) => {
    response.set('Cache-Control', 'no-store');
    const { userId, sessionVersion } = await consumeEventTicket(request.query.ticket);
    const { editId, publish } = request.query;
    if (publish !== undefined && (publish !== '1' || editId !== undefined)) {
      throw new HttpError(400, 'INVALID_INPUT', 'Invalid event selection');
    }
    if (editId !== undefined && (typeof editId !== 'string' || !/^[a-f0-9]{24}$/.test(editId))) {
      throw new HttpError(400, 'INVALID_INPUT', 'Invalid edit ID');
    }
    if (!await verifyActiveEventSession(userId, sessionVersion)) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    response.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    response.flushHeaders();
    let closed = false;
    let polling = false;
    let timer;
    const stopStream = () => {
      closed = true;
      clearInterval(timer);
    };
    async function poll() {
      if (closed || polling) return;
      polling = true;
      try {
        if (!await verifyActiveEventSession(userId, sessionVersion)) {
          stopStream();
          response.end();
          return;
        }
        const event = publish ? 'publish' : editId ? 'render' : 'jobs';
        const data = publish ? await listPosts(userId) : editId ? await renderStatus(userId, editId) : await listIngestProgress(userId, 50);
        if (closed) return;
        if (!await verifyActiveEventSession(userId, sessionVersion)) {
          stopStream();
          response.end();
          return;
        }
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        if (!closed) response.write('event: unavailable\ndata: {}\n\n');
        stopStream();
        response.end();
      } finally { polling = false; }
    }
    timer = setInterval(() => { void poll(); }, pollMs);
    timer.unref?.();
    response.on('close', stopStream);
    await poll();
  });

  return router;
}

export const eventsRouter = createEventsRouter();
