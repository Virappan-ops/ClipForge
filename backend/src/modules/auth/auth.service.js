import { activeAccount, withAccount } from '../../services/accountLifecycle.js';
import { sendCode, verifyCode } from './otp.js';
import bcrypt from 'bcrypt';
import { requireEnrollment } from './enrollment.js';
import mongoose from 'mongoose';
import { User } from '../../models/user.js';
import { RefreshSession } from '../../models/refreshSession.js';
import { HttpError } from '../../utils/httpError.js';
import {
  hashToken, refreshLifetimeMs, signAccessToken, signRefreshToken, verifyRefreshToken,
} from './auth.tokens.js';

export function publicUser(user) {
  return { id: String(user._id), email: user.email, name: user.name, role: user.role, authMethod:user.googleSubject?'google':'password',
    emailVerifiedAt:user.emailVerifiedAt ?? null,avatarUrl:user.avatarUrl ?? null, customAvatar:user.customAvatar ?? null };
}

export async function issueSession(user) {
  return withAccount(user._id,'session',()=>createSession(user));
}
async function createSession(user) {
  const userId = String(user._id);
  const sessionId = new mongoose.Types.ObjectId();
  const [accessToken, refreshToken] = await Promise.all([
    signAccessToken(userId,user.sessionVersion,String(sessionId)), signRefreshToken(userId,user.sessionVersion),
  ]);
  await RefreshSession.create({
    _id: sessionId,
    userId: user._id,
    tokenHash: hashToken(refreshToken),
    expiresAt: new Date(Date.now() + refreshLifetimeMs),
  });
  return { user: publicUser(user), accessToken, refreshToken };
}

export function needsLoginCode(lastLogin, now = Date.now()) {
  const elapsed = now - lastLogin?.getTime();
  return !(elapsed >= 0 && elapsed < 24 * 60 * 60 * 1000);
}

async function interactiveSession(user) {
  const session = await issueSession(user);
  const updated = await User.updateOne({ ...activeAccount, _id:user._id,
    $expr:{ $eq:[{ $ifNull:['$sessionVersion',0] },user.sessionVersion ?? 0] } },
    { $max:{ lastInteractiveLoginAt:new Date() } });
  if (!updated.matchedCount) throw new HttpError(401,'CREDENTIALS_CHANGED','Please sign in again');
  return session;
}

const loginPurpose = user => 'login:'+user.id+':'+(user.sessionVersion ?? 0);

export async function continueLogin({email,challengeId,code}) {
  const user = await User.findOne({ ...activeAccount,email,passwordHash:{$type:'string'},googleSubject:{$exists:false}});
  if (!user) throw new HttpError(400,'INVALID_CODE','Invalid or expired login challenge');
  if (code === undefined) return {challengeId:await withAccount(user.id,'login-email',()=>sendCode(email,loginPurpose(user),challengeId))};
  await verifyCode(email,loginPurpose(user),code,challengeId);
  return interactiveSession(user);
}

export async function register({ email, password, name }) {
  const existing = await User.findOne({ ...activeAccount, email }).select('+passwordHash');
  if (existing) {
    if (!existing.emailVerifiedAt && existing.passwordHash && await bcrypt.compare(password, existing.passwordHash)) {
      const verified = await User.findOneAndUpdate({ ...activeAccount, _id: existing._id, passwordHash: existing.passwordHash },
        { $set: { emailVerifiedAt: new Date() } }, { returnDocument: 'after' });
      if (verified) return interactiveSession(verified);
    }
    throw new HttpError(409, 'EMAIL_IN_USE', 'Email is already registered');
  }
  requireEnrollment(email);
  const passwordHash = await bcrypt.hash(password, 12);
  const user = await User.create({ email, passwordHash, name, role: 'user', emailVerifiedAt: new Date() });
  return interactiveSession(user);
}

export async function login({ email, password }) {
  const user = await User.findOne({ ...activeAccount, email }).select('+passwordHash');
  if (!user?.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
    throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }
  if (needsLoginCode(user.lastInteractiveLoginAt)) {
    return {challengeId:await withAccount(user.id,'login-email',()=>sendCode(email,loginPurpose(user)))};
  }
  return interactiveSession(user);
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
  return withAccount(userId,'refresh',async () => {
    const session = await RefreshSession.findOneAndUpdate({
      userId, tokenHash: hashToken(refreshToken), revokedAt: null,
      expiresAt: { $gt: new Date() },
    }, { $set: { revokedAt: new Date() } });
    if (!session) {
      throw new HttpError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
    }
    const user = await User.findOne({ _id: userId },'+googleSubject');
    if (!user || (user.sessionVersion ?? 0) !== (payload.version ?? 0)) {
      throw new HttpError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
    }
    return createSession(user);
  });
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

  await withAccount(payload.sub,'logout',()=>RefreshSession.updateOne({
    userId: new mongoose.Types.ObjectId(payload.sub),
    tokenHash: hashToken(refreshToken),
    revokedAt: null,
  }, { $set: { revokedAt: new Date() } })).catch(error=>{if(error.code!=='ACCOUNT_UNAVAILABLE') throw error;});
}
