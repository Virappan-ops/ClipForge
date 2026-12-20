import { activeAccount, admit, release } from '../services/accountLifecycle.js';
import mongoose from 'mongoose';
import { User } from '../models/user.js';
import { verifyAccessToken } from '../modules/auth/auth.tokens.js';
import { HttpError } from '../utils/httpError.js';

async function authenticateRequest(request, response, next, { admitOperation = true } = {}) {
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
    const user = await User.findOne({ _id: payload.sub,...activeAccount },'+googleSubject');

    if (!user || (user.sessionVersion ?? 0) !== (payload.version ?? 0)) {
      return next(new HttpError(401, 'UNAUTHORIZED', 'Authentication required'));
    }

    if (admitOperation && !request.accountAdmitted && !['GET','HEAD','OPTIONS'].includes(request.method)) {
      const token = await admit(user.id,'http:'+request.method);
      request.accountAdmitted = true;
      request.accountOperationToken = token;
      // Premature close is not proof the handler stopped. Keep the durable fence in that case.
      let prematureClose = false;
      let handled = false;
      response.once('close', () => {
        if (!response.writableFinished) prematureClose = true;
      });
      const origEnd = response.end.bind(response);
      response.end = function (...args) {
        if (handled || prematureClose || response.statusCode >= 500) {
          return origEnd(...args);
        }
        handled = true;
        release(user.id, token).then(
          () => origEnd(...args),
          (releaseError) => {
            console.error('Account request claim needs recovery', releaseError);
            if (!response.headersSent) {
              response.statusCode = 500;
              response.removeHeader('Content-Length');
              response.setHeader('Content-Type', 'application/json');
              return origEnd(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Request failed' } }));
            }
            return origEnd(...args);
          },
        );
        return response;
      };
    }
    request.authenticatedSessionVersion = user.sessionVersion ?? 0;
    request.authenticatedSessionId = payload.sid;
    request.user = user;
    return next();
  } catch (error) {
    return next(error);
  }
}

export function requireAuth(request, response, next) {
  return authenticateRequest(request, response, next, { admitOperation: true });
}

export function requireAuthenticatedIdentity(request, response, next) {
  return authenticateRequest(request, response, next, { admitOperation: false });
}

export const requireAuthForDeletion = requireAuthenticatedIdentity;
