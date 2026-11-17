import mongoose from 'mongoose';
import { HttpError } from '../utils/httpError.js';

export function requireOwned(Model, parameter = 'id') {
  return async (request, response, next) => {
    const id = request.params[parameter];
    if (!mongoose.isValidObjectId(id)) {
      return next(new HttpError(404, 'NOT_FOUND', 'Resource not found'));
    }
    const resource = await Model.findOne({ _id: id, userId: request.user._id });
    if (!resource) return next(new HttpError(404, 'NOT_FOUND', 'Resource not found'));
    response.locals.resource = resource;
    return next();
  };
}
