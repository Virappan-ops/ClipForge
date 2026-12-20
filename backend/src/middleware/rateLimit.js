import { isIP } from 'node:net';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { HttpError } from '../utils/httpError.js';

const RATE_LIMIT_KEY = Symbol('clipforge.rateLimitKey');
const DEFAULT_IPV6_SUBNET = 56;

export function isDisconnectedRequest(request, response) {
  return Boolean(
    request?.aborted
      || request?.socket?.destroyed
      || response?.destroyed
      || response?.socket?.destroyed
      || response?.writableEnded
      || response?.writableFinished
      || (request?.destroyed && request?.complete !== true),
  );
}

export function resolveRateLimitKey(request, {
  keyMode = 'user-or-ip',
  ipv6Subnet = DEFAULT_IPV6_SUBNET,
} = {}) {
  const userId = request?.user?._id ?? request?.user?.id;
  const hasUser = userId !== undefined && userId !== null && String(userId).trim().length > 0;

  if (keyMode === 'user') {
    return hasUser ? `user:${String(userId)}` : null;
  }

  if (keyMode === 'user-or-ip' && hasUser) {
    return `user:${String(userId)}`;
  }

  // Only inspect Express's trust-proxy-derived request.ip; never trust raw forwarding headers.
  const rawIp = typeof request?.ip === 'string' ? request.ip.trim() : '';
  if (!rawIp || isIP(rawIp) === 0) {
    return null;
  }

  const normalizedIp = ipKeyGenerator(rawIp, ipv6Subnet);
  if (typeof normalizedIp !== 'string' || normalizedIp.length === 0) {
    return null;
  }
  return `ip:${normalizedIp}`;
}

export function createRateLimiter({
  keyMode = 'user-or-ip',
  ipv6Subnet = DEFAULT_IPV6_SUBNET,
  skip,
  ...rateLimitOptions
} = {}) {
  const limiter = rateLimit({
    ...rateLimitOptions,
    keyGenerator: (request) => {
      const resolved = request?.[RATE_LIMIT_KEY];
      if (typeof resolved !== 'string' || resolved.length === 0) {
        throw new HttpError(400, 'CLIENT_IDENTITY_UNAVAILABLE', 'Unable to verify client identity');
      }
      return resolved;
    },
  });

  return async function safeRateLimitMiddleware(request, response, next) {
    if (isDisconnectedRequest(request, response)) {
      if (response && !response.destroyed && !response.writableEnded) {
        if (typeof response.destroy === 'function') {
          response.destroy();
        } else if (!response.headersSent && typeof response.status === 'function') {
          response.status(503).end();
        } else if (typeof response.end === 'function') {
          response.end();
        }
      }
      return;
    }

    if (typeof skip === 'function' && await skip(request, response)) {
      return next();
    }

    const key = resolveRateLimitKey(request, { keyMode, ipv6Subnet });
    if (!key) {
      return next(new HttpError(400, 'CLIENT_IDENTITY_UNAVAILABLE', 'Unable to verify client identity'));
    }

    request[RATE_LIMIT_KEY] = key;
    return limiter(request, response, next);
  };
}
