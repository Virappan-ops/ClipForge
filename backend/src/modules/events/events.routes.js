import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { listIngestProgress } from '../../services/ingestProgressView.js';
import { consumeEventTicket, issueEventTicket } from './events.tickets.js';

export const eventsRouter = Router();

eventsRouter.post('/ticket', requireAuth, async (request, response) => {
  response.set('Cache-Control', 'no-store');
  const ticket = await issueEventTicket(request.user._id);
  response.json({ ticket, expiresIn: 60 });
});

eventsRouter.get('/', async (request, response) => {
  response.set('Cache-Control', 'no-store');
  const userId = await consumeEventTicket(request.query.ticket);
  response.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
  response.flushHeaders();
  let closed = false;
  let polling = false;
  async function poll() {
    if (closed || polling) return;
    polling = true;
    try {
      const jobs = await listIngestProgress(userId, 50);
      if (!closed) response.write(`event: jobs\ndata: ${JSON.stringify(jobs)}\n\n`);
    } catch {
      if (!closed) response.write('event: unavailable\ndata: {}\n\n');
      response.end();
    } finally { polling = false; }
  }
  const timer = setInterval(() => { void poll(); }, 2000);
  response.on('close', () => { closed = true; clearInterval(timer); });
  await poll();
});
