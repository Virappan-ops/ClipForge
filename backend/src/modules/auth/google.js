import { randomBytes } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { env } from '../../config/env.js';
import { HttpError } from '../../utils/httpError.js';
import { User } from '../../models/user.js';
import { requireEnrollment } from './enrollment.js';
import { ticketRedis } from '../events/events.tickets.js';
import { hashToken } from './auth.tokens.js';

const verifier = new OAuth2Client();
export function checkOrigin(req) {
  if (req.get('origin') !== env.frontendOrigin) throw new HttpError(403, 'INVALID_ORIGIN', 'Invalid login origin');
  if (!process.env.GOOGLE_LOGIN_CLIENT_ID) throw new HttpError(503, 'GOOGLE_DISABLED', 'Google Sign-In is unavailable');
}
export async function createChallenge() {
  const nonce = randomBytes(32).toString('hex');
  await (await ticketRedis()).set('google-login:'+hashToken(nonce), '1', { EX: 300 });
  return nonce;
}
async function consume(nonce) {
  return (await ticketRedis()).getDel('google-login:'+hashToken(nonce));
}

export async function verifyGoogleIdentity(credential, nonce, verify = options => verifier.verifyIdToken(options), consumeNonce = consume) {
  if (!/^[a-f0-9]{64}$/.test(nonce || '')) throw new HttpError(401, 'INVALID_GOOGLE', 'Google verification expired');
  const audience = process.env.GOOGLE_LOGIN_CLIENT_ID;
  if (!audience) throw new HttpError(503, 'GOOGLE_DISABLED', 'Google Sign-In is unavailable');
  let payload;
  try { payload = (await verify({ idToken: credential, audience })).getPayload(); }
  catch { throw new HttpError(401, 'INVALID_GOOGLE', 'Google verification failed'); }
  if (payload?.aud !== audience || !['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss) ||
      !Number.isFinite(payload.exp) || payload.exp <= Date.now() / 1000 || payload.email_verified !== true ||
      typeof payload.email !== 'string' || !payload.sub || payload.nonce !== nonce ||
      !(await consumeNonce(nonce))) {
    throw new HttpError(401, 'INVALID_GOOGLE', 'Invalid or expired Google identity');
  }
  let avatarUrl;
  try {
    const url = new URL(payload.picture);
    if (url.protocol === 'https:' && url.hostname.endsWith('.googleusercontent.com') && !url.username && !url.password && !url.port) avatarUrl = url.href;
  } catch { /* Google profiles may omit a photo. */ }
  return { sub: payload.sub, email: payload.email, name: payload.name, avatarUrl };
}

export async function googleUser(credential, nonce, verify = options => verifier.verifyIdToken(options), consumeNonce = consume) {
  const identity = await verifyGoogleIdentity(credential, nonce, verify, consumeNonce);
  const { avatarUrl } = identity;
  const existing = await User.findOne({ googleSubject: identity.sub });
  if (existing) {
    const updated = await User.findOneAndUpdate({ deletionState: { $exists: false }, _id: existing.id, googleSubject: identity.sub },
      {
        $set: { ...(avatarUrl && { avatarUrl }), ...(existing.email === identity.email.toLowerCase() && !existing.emailVerifiedAt && { emailVerifiedAt: new Date() }) },
        ...(!avatarUrl && { $unset: { avatarUrl: 1 } }),
      },
      { returnDocument: 'after', projection: '+googleSubject' });
    if (!updated) throw new HttpError(409, 'ACCOUNT_UNAVAILABLE', 'Account is unavailable');
    return updated;
  }
  requireEnrollment(identity.email);
  try { return await User.create({ googleSubject: identity.sub, emailVerifiedAt: new Date(), avatarUrl, email: identity.email, name: identity.name || identity.email }); }
  catch (error) {
    if (error.code === 11000) throw new HttpError(409, 'ACCOUNT_CONFLICT', 'Account already exists. Use your existing sign-in method.');
    throw error;
  }
}
