import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { listIngestProgress } from '../../services/ingestProgressView.js';
import { consumeEventTicket, issueEventTicket } from './events.tickets.js';

import { renderStatus } from '../edits/edits.render.js';
import { HttpError } from '../../utils/httpError.js';
import { listPosts } from '../social/social.routes.js';

export const eventsRouter = Router();

eventsRouter.post('/ticket', requireAuth, async (request, response) => {
  response.set('Cache-Control', 'no-store');
  const ticket = await issueEventTicket(request.user._id);
  response.json({ ticket, expiresIn: 60 });
});

eventsRouter.get('/', async (request, response) => {
  response.set('Cache-Control', 'no-store');
  const userId = await consumeEventTicket(request.query.ticket);
  const { editId,publish } = request.query;
  if (publish !== undefined && (publish !== '1' || editId !== undefined)) {
    throw new HttpError(400,'INVALID_INPUT','Invalid event selection');
  }
  if (editId !== undefined && (typeof editId !== 'string' || !/^[a-f0-9]{24}$/.test(editId))) {
    throw new HttpError(400, 'INVALID_INPUT', 'Invalid edit ID');
  }
  response.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
  response.flushHeaders();
  let closed = false;
  let polling = false;
  async function poll() {
    if (closed || polling) return;
    polling = true;
    try {
      const event = publish ? 'publish' : editId ? 'render' : 'jobs';
      const data = publish ? await listPosts(userId) : editId ? await renderStatus(userId, editId) : await listIngestProgress(userId, 50);
      if (!closed) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      if (!closed) response.write('event: unavailable\ndata: {}\n\n');
      response.end();
    } finally { polling = false; }
  }
  const timer = setInterval(() => { void poll(); }, 2000);
  response.on('close', () => { closed = true; clearInterval(timer); });
  await poll();
});
