import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { listBackgroundTasks } from './tasks.service.js';

export const tasksRouter = Router();
tasksRouter.use(requireAuth);

tasksRouter.get('/', async (request, response) => {
  response.set('Cache-Control', 'private, no-store');
  response.json(await listBackgroundTasks(request.user._id));
});
