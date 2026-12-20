import { configuredLimit } from '../config/resourceLimits.js';
import { createRateLimiter } from './rateLimit.js';
import { HttpError } from '../utils/httpError.js';

export function hourlyAdmission(name, productionDefault) {
  const limit = configuredLimit(name, process.env.NODE_ENV === 'production' ? productionDefault : 0);
  return limit ? createRateLimiter({ keyMode:'user',windowMs:3600000,limit,
    standardHeaders:'draft-8',legacyHeaders:false,
    handler:(_req,_res,next) => next(new HttpError(429,'RESOURCE_RATE_LIMIT','Account resource request limit reached; retry later')),
  }) : (_req,_res,next) => next();
}

export const uploadAdmission = hourlyAdmission('UPLOAD_REQUESTS_PER_HOUR', 6);
export const analysisAdmission = hourlyAdmission('ANALYSIS_REQUESTS_PER_HOUR', 12);
// Shared across editor, Shorts, batch and Brand Studio admission, not cancellation/deletion.
export const renderAdmission = hourlyAdmission('RENDER_REQUESTS_PER_HOUR', 30);
