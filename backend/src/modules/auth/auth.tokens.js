import { createHash, randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { env } from '../../config/env.js';

const accessKey = new TextEncoder().encode(env.jwtAccessSecret);
const refreshKey = new TextEncoder().encode(env.jwtRefreshSecret);
const issuer = 'clipforge-ai';
const accessAudience = 'clipforge-access';
const refreshAudience = 'clipforge-refresh';
export const refreshLifetimeMs = 30 * 24 * 60 * 60 * 1000;

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export async function signAccessToken(userId, version = 0, sessionId) {
  return new SignJWT({ type: 'access', version, sid: sessionId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(accessAudience)
    .setSubject(String(userId))
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(accessKey);
}

export async function signRefreshToken(userId, version = 0) {
  return new SignJWT({ type: 'refresh', version })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(refreshAudience)
    .setSubject(String(userId))
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('30d')
    .sign(refreshKey);
}

async function verify(token, key, audience, type) {
  const { payload } = await jwtVerify(token, key, {
    issuer, audience, algorithms: ['HS256'],
  });
  if (payload.type !== type || typeof payload.sub !== 'string') {
    throw new Error('Invalid token type or subject');
  }
  return payload;
}

export function verifyAccessToken(token) {
  return verify(token, accessKey, accessAudience, 'access');
}

export function verifyRefreshToken(token) {
  return verify(token, refreshKey, refreshAudience, 'refresh');
}
