import mongoose from 'mongoose';
import { User } from '../models/user.js';
import { verifyAccessToken } from '../modules/auth/auth.tokens.js';
import { HttpError } from '../utils/httpError.js';

export async function requireAuth(request, response, next) {
  const match = /^Bearer (\S+)$/.exec(request.get('authorization') || '');

  if (!match) {
    return next(new HttpError(401, 'UNAUTHORIZED', 'Authentication required'));
  }

  let payload;

  try {
    payload = await verifyAccessToken(match[1]);

    if (!mongoose.isValidObjectId(payload.sub)) {
      throw new Error('Invalid subject');
    }
  } catch {
    return next(new HttpError(401, 'UNAUTHORIZED', 'Authentication required'));
  }

  try {
    const user = await User.findOne({ _id: payload.sub });

    if (!user) {
      return next(new HttpError(401, 'UNAUTHORIZED', 'Authentication required'));
    }

    request.user = user;
    return next();
  } catch (error) {
    return next(error);
  }
}