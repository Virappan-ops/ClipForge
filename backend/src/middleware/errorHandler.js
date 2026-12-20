import { HttpError } from '../utils/httpError.js';

export function errorHandler(error, request, response, next) {
  if (response.headersSent) return next(error);
  if (error instanceof HttpError) {
    const body = { code: error.code, message: error.message };
    if (error.details) body.details = error.details;
    return response.status(error.status).json({ error: body });
  }
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') {
    return response.status(507).json({ error: { code: 'INSUFFICIENT_STORAGE', message: 'Storage is full. The operation did not complete; contact the deployment owner.' } });
  }
  if (error?.code === 11000) {
    return response.status(409).json({
      error: { code: 'CONFLICT', message: 'Resource already exists' },
    });
  }
  if (error?.type === 'entity.too.large') {
    return response.status(413).json({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' },
    });
  }
  console.error('Request failed:', error);
  return response.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'Request failed' },
  });
}
