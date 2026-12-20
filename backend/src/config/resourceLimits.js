import './env.js';

export function configuredLimit(name, fallback = 0) {
  const value = process.env[name];
  const result = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > 1000000) {
    throw new Error(name + ' must be an integer from 0 to 1000000');
  }
  return result;
}

export const accountOperationLimit = configuredLimit('MAX_ACCOUNT_OPERATIONS', process.env.NODE_ENV === 'production' ? 32 : 0);
export const mediaFreeMb = configuredLimit('MIN_MEDIA_FREE_MB', process.env.NODE_ENV === 'production' ? 1024 : 0);
export const sourceDurationLimit = configuredLimit('MAX_SOURCE_DURATION_SECONDS', process.env.NODE_ENV === 'production' ? 3600 : 0);
export const enhancedDailyLimit = configuredLimit('ENHANCED_ANALYSIS_PER_DAY', process.env.NODE_ENV === 'production' ? 3 : 0);
