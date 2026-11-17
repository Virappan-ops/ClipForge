import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { User } from '../../models/user.js';
import { RefreshSession } from '../../models/refreshSession.js';
import { HttpError } from '../../utils/httpError.js';
import {
  hashToken, refreshLifetimeMs, signAccessToken, signRefreshToken, verifyRefreshToken,
} from './auth.tokens.js';

export function publicUser(user) {
  return { id: String(user._id), email: user.email, name: user.name, role: user.role };
}

async function issueSession(user) {
  const userId = String(user._id);
  const [accessToken, refreshToken] = await Promise.all([
    signAccessToken(userId), signRefreshToken(userId),
  ]);
  await RefreshSession.create({
    userId: user._id,
    tokenHash: hashToken(refreshToken),
    expiresAt: new Date(Date.now() + refreshLifetimeMs),
  });
  return { user: publicUser(user), accessToken, refreshToken };
}

export async function register({ email, password, name }) {
  if (await User.exists({ email })) {
    throw new HttpError(409, 'EMAIL_IN_USE', 'Email is already registered');
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const user = await User.create({ email, passwordHash, name, role: 'user' });
  return issueSession(user);
}

export async function login({ email, password }) {
  const user = await User.findOne({ email }).select('+passwordHash');
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }
  return issueSession(user);
}

export async function refresh(refreshToken) {
  let payload;
  try {
    payload = await verifyRefreshToken(refreshToken);
  } catch {
    throw new HttpError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
  }
  if (!mongoose.isValidObjectId(payload.sub)) {
    throw new HttpError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
  }
  const userId = new mongoose.Types.ObjectId(payload.sub);
  const session = await RefreshSession.findOneAndUpdate({
    userId, tokenHash: hashToken(refreshToken), revokedAt: null,
    expiresAt: { $gt: new Date() },
  }, { $set: { revokedAt: new Date() } });
  if (!session) {
    throw new HttpError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
  }
  const user = await User.findOne({ _id: userId });
  if (!user) {
    throw new HttpError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
  }
  return issueSession(user);
}

export async function logout(refreshToken) {
  if (!refreshToken) return;

  let payload;

  try {
    payload = await verifyRefreshToken(refreshToken);
  } catch {
    // Invalid token: route will clear the cookie.
    return;
  }

  if (!mongoose.isValidObjectId(payload.sub)) return;

  await RefreshSession.updateOne({
    userId: new mongoose.Types.ObjectId(payload.sub),
    tokenHash: hashToken(refreshToken),
    revokedAt: null,
  }, { $set: { revokedAt: new Date() } });
}