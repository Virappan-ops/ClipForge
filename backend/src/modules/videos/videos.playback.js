import { createHash, randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { z } from 'zod';
import { Video, VideoDeletionJournal } from '../../models/media.js';
import { Asset } from '../../models/shorts.js';
import { User } from '../../models/user.js';
import { RefreshSession } from '../../models/refreshSession.js';
import { activeAccount } from '../../services/accountLifecycle.js';
import { HttpError } from '../../utils/httpError.js';
import { ticketRedis } from '../events/events.tickets.js';

export const PLAYBACK_TICKET_TTL_SECONDS = 300;
const PLAYBACK_MAX_SESSION_MS = 4 * 60 * 60 * 1000;
const ticketPattern = /^[A-Za-z0-9_-]{43}$/;

export const playbackTicketBody = z.strictObject({
  ticket: z.string().regex(ticketPattern),
});

function unavailable() {
  return new HttpError(503, 'PLAYBACK_UNAVAILABLE', 'Video playback authorization is temporarily unavailable');
}

function key(ticket) {
  return `video-playback:${createHash('sha256').update(ticket).digest('hex')}`;
}

export async function issuePlaybackTicket(userId, videoId, sessionVersion = 0, {
  sessionId,
  ttlSeconds = PLAYBACK_TICKET_TTL_SECONDS,
  maxSessionMs = PLAYBACK_MAX_SESSION_MS,
  resourceType = 'video',
} = {}) {
  const version = Number(sessionVersion ?? 0);
  if (!await liveSession(userId, sessionId)) throw new HttpError(401, 'UNAUTHORIZED', 'Refresh your session for playback');
  if (!mongoose.isValidObjectId(userId) || !mongoose.isValidObjectId(videoId) ||
      !Number.isSafeInteger(version) || version < 0 || !['video', 'asset'].includes(resourceType)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  const ticket = randomBytes(32).toString('base64url');
  const now = Date.now();
  const payload = JSON.stringify({
    userId: String(userId),
    videoId: String(videoId),
    resourceType,
    sessionVersion: version,
    purpose: 'video-playback',
    sessionId,
    createdAt: now,
    maxExpiresAt: now + maxSessionMs,
  });
  try {
    const result = await (await ticketRedis()).set(key(ticket), payload, { EX: ttlSeconds, NX: true });
    if (result !== 'OK') throw unavailable();
    return { ticket, expiresIn: ttlSeconds };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw unavailable();
  }
}

function liveSession(userId, sessionId) {
  return mongoose.isObjectIdOrHexString(sessionId) &&
    RefreshSession.exists({ _id: sessionId, userId, revokedAt: null, expiresAt: { $gt: new Date() } });
}

async function readTicketRecord(ticket) {
  if (typeof ticket !== 'string' || !ticketPattern.test(ticket)) return null;
  let stored;
  try {
    stored = await (await ticketRedis()).get(key(ticket));
  } catch {
    return null;
  }
  if (!stored) return null;
  let parsed;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' ||
      parsed.purpose !== 'video-playback' ||
      !mongoose.isValidObjectId(parsed.userId) ||
      !mongoose.isValidObjectId(parsed.videoId) ||
      !Number.isSafeInteger(parsed.sessionVersion) ||
      parsed.sessionVersion < 0 ||
      (Number.isFinite(parsed.maxExpiresAt) && Date.now() >= parsed.maxExpiresAt)) {
    return null;
  }
  return parsed;
}

export async function renewPlaybackTicket(ticket, userId, videoId, sessionVersion = 0, {
  sessionId,
  ttlSeconds = PLAYBACK_TICKET_TTL_SECONDS,
  resourceType = 'video',
} = {}) {
  const parsed = await readTicketRecord(ticket);
  if (!parsed ||
      (parsed.resourceType ?? 'video') !== resourceType ||
      String(parsed.userId) !== String(userId) ||
      String(parsed.videoId) !== String(videoId) ||
      parsed.sessionVersion !== Number(sessionVersion ?? 0) ||
      parsed.sessionId !== sessionId || !await liveSession(userId, sessionId)) {
    throw new HttpError(401, 'PLAYBACK_TICKET_EXPIRED', 'Playback authorization expired');
  }
  if (resourceType === 'asset') {
    const asset = await Asset.findOne({ _id: videoId, userId, status: { $ne: 'deleting' } })
      .select('path').lean();
    if (!asset?.path) throw new HttpError(404, 'NOT_FOUND', 'Resource not found');
  } else {
    const deleting = await VideoDeletionJournal.exists({ userId, videoId });
    const video = !deleting && await Video.findOne({ _id: videoId, userId, status: { $ne: 'deleting' } })
      .select('proxyPath ingest.proxyHash').lean();
    if (!video?.proxyPath || !video?.ingest?.proxyHash) {
      throw new HttpError(404, 'NOT_FOUND', 'Resource not found');
    }
  }
  const remainingWindowSeconds = Number.isFinite(parsed.maxExpiresAt)
    ? Math.max(1, Math.floor((parsed.maxExpiresAt - Date.now()) / 1000))
    : ttlSeconds;
  const effectiveTtl = Math.min(ttlSeconds, remainingWindowSeconds);
  try {
    const updated = await (await ticketRedis()).expire(key(ticket), effectiveTtl);
    if (!updated) throw new HttpError(401, 'PLAYBACK_TICKET_EXPIRED', 'Playback authorization expired');
    return { renewed: true, expiresIn: effectiveTtl };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw unavailable();
  }
}

export async function revokePlaybackTicket(ticket, userId, videoId, sessionId, { resourceType = 'video' } = {}) {
  const parsed = await readTicketRecord(ticket);
  if (!parsed || (parsed.resourceType ?? 'video') !== resourceType || parsed.sessionId !== sessionId || String(parsed.userId) !== String(userId) || String(parsed.videoId) !== String(videoId)) {
    return false;
  }
  try {
    return Boolean(await (await ticketRedis()).del(key(ticket)));
  } catch {
    return false;
  }
}

export async function verifyPlaybackStreamRequest(ticket, videoId, { resourceType = 'video' } = {}) {
  if (!mongoose.isValidObjectId(videoId)) return null;
  const parsed = await readTicketRecord(ticket);
  if (!parsed || (parsed.resourceType ?? 'video') !== resourceType || String(parsed.videoId) !== String(videoId)) return null;

  const user = await User.findOne({ _id: parsed.userId, ...activeAccount })
    .select('_id sessionVersion').lean();
  if (!user || (user.sessionVersion ?? 0) !== parsed.sessionVersion) return null;
  if (!await liveSession(user._id, parsed.sessionId)) return null;

  if (resourceType === 'asset') {
    const asset = await Asset.findOne({ _id: videoId, userId: user._id, status: { $ne: 'deleting' } });
    if (!asset) return null;
    return { user, asset };
  }

  if (await VideoDeletionJournal.exists({ userId: user._id, videoId })) return null;
  const video = await Video.findOne({ _id: videoId, userId: user._id, status: { $ne: 'deleting' } });
  if (!video) return null;

  return { user, video };
}
