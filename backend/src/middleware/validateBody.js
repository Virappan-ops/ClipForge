import { HttpError } from '../utils/httpError.js';

export function validateBody(schema) {
  return (request, response, next) => {
    const result = schema.safeParse(request.body);
    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        path: issue.path.join('.'), message: issue.message,
      }));
      return next(new HttpError(400, 'VALIDATION_ERROR', 'Invalid request body', details));
    }
    request.validatedBody = result.data;
    return next();
  };
}
