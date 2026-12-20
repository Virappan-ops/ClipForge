import { createHash, randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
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

export async function issueEventTicket(userId, sessionVersion = 0) {
  const version = Number(sessionVersion ?? 0);
  if (!mongoose.isValidObjectId(userId) || !Number.isSafeInteger(version) || version < 0) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  const ticket = randomBytes(32).toString('base64url');
  try {
    const payload = JSON.stringify({ userId: String(userId), sessionVersion: version });
    const result = await (await ticketRedis()).set(key(ticket), payload, { EX: 60, NX: true });
    if (result !== 'OK') throw unavailable();
    return ticket;
  } catch { throw unavailable(); }
}

export async function consumeEventTicket(ticket) {
  if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
    throw new HttpError(401, 'INVALID_EVENT_TICKET', 'Invalid or expired event ticket');
  }
  let stored;
  try { stored = await (await ticketRedis()).getDel(key(ticket)); }
  catch { throw unavailable(); }
  if (!stored) throw new HttpError(401, 'INVALID_EVENT_TICKET', 'Invalid or expired event ticket');
  let parsed;
  try { parsed = JSON.parse(stored); } catch {
    throw new HttpError(401, 'INVALID_EVENT_TICKET', 'Invalid or expired event ticket');
  }
  if (!parsed || typeof parsed !== 'object' || !mongoose.isValidObjectId(parsed.userId) ||
      !Number.isSafeInteger(parsed.sessionVersion) || parsed.sessionVersion < 0) {
    throw new HttpError(401, 'INVALID_EVENT_TICKET', 'Invalid or expired event ticket');
  }
  return { userId: parsed.userId, sessionVersion: parsed.sessionVersion };
}

export async function closeEventTicketStore() {
  if (connecting) await connecting.catch(() => {});
  if (client?.isOpen) await client.quit();
  client = undefined;
}
