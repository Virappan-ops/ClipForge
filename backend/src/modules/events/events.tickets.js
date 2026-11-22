import { createHash, randomBytes } from 'node:crypto';
import { createClient } from 'redis';
import { env } from '../../config/env.js';
import { HttpError } from '../../utils/httpError.js';

let client;
let connecting;

function unavailable() {
  return new HttpError(503, 'EVENTS_UNAVAILABLE', 'Events are temporarily unavailable');
}

export async function ticketRedis() {
  if (client?.isReady) return client;
  if (!connecting) {
    const candidate = createClient({ url: env.redisUrl, disableOfflineQueue: true,
      socket: { connectTimeout: 2000, reconnectStrategy: false } });
    candidate.on('error', () => {});
    connecting = candidate.connect().then(() => {
      client = candidate;
      return candidate;
    }).catch(() => {
      candidate.destroy();
      throw unavailable();
    }).finally(() => { connecting = undefined; });
  }
  return connecting;
}

function key(ticket) {
  return `sse-ticket:${createHash('sha256').update(ticket).digest('hex')}`;
}

export async function issueEventTicket(userId) {
  const ticket = randomBytes(32).toString('base64url');
  try {
    const result = await (await ticketRedis()).set(key(ticket), String(userId), { EX: 60, NX: true });
    if (result !== 'OK') throw unavailable();
    return ticket;
  } catch { throw unavailable(); }
}

export async function consumeEventTicket(ticket) {
  if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
    throw new HttpError(401, 'INVALID_EVENT_TICKET', 'Invalid or expired event ticket');
  }
  let userId;
  try { userId = await (await ticketRedis()).getDel(key(ticket)); }
  catch { throw unavailable(); }
  if (!userId) throw new HttpError(401, 'INVALID_EVENT_TICKET', 'Invalid or expired event ticket');
  return userId;
}

export async function closeEventTicketStore() {
  if (connecting) await connecting.catch(() => {});
  if (client?.isOpen) await client.quit();
  client = undefined;
}
