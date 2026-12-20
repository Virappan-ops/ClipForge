import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { videoRouter } from './modules/videos/videos.routes.js';
import { assetsRouter } from './modules/assets/assets.routes.js';
import { dashboardRouter } from './modules/dashboard/dashboard.routes.js';
import { eventsRouter } from './modules/events/events.routes.js';
import { analysisRouter } from './modules/analysis/analysis.routes.js';
import { shortsRouter } from './modules/shorts/shorts.routes.js';
import { editsRouter } from './modules/edits/edits.routes.js';
import { brandRouter } from './modules/brand/brand.routes.js';
import { socialRouter } from './modules/social/social.routes.js';
import { analyticsRouter } from './modules/analytics/analytics.routes.js';
import { tasksRouter } from './modules/tasks/tasks.routes.js';
import { getHealth } from './services/dependencies.js';

export const app = express();
app.set('trust proxy', env.trustProxy);

app.use(helmet());
app.use((request, response, next) => {
  const origin = request.get('origin');
  if (origin && origin !== env.frontendOrigin) {
    return response.status(403).json({ error: { code: 'FORBIDDEN', message: 'Origin not allowed' } });
  }
  if (origin) {
    response.set('Access-Control-Allow-Origin', origin);
    response.set('Access-Control-Allow-Credentials', 'true');
    response.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    response.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, If-Match, Range');
    response.set('Access-Control-Expose-Headers', 'ETag, Accept-Ranges, Content-Range, Content-Length');
  }
  response.vary('Origin');
  if (request.method === 'OPTIONS') {
    return response.status(204).end();
  }
  return next();
});
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

app.get('/health', async (request, response) => {
  const health = await getHealth();
  response.status(health.status === 'up' ? 200 : 503).json(health);
});

app.use('/api/auth', authRouter);
app.use('/api/videos', videoRouter);
app.use('/api/assets', assetsRouter);
app.use('/api/dashboard', dashboardRouter);
app.use('/api/events', eventsRouter);
app.use('/api', analysisRouter);
app.use('/api', shortsRouter);
app.use('/api/edits', editsRouter);
app.use('/api/brand', brandRouter);
app.use('/api/social', socialRouter);
app.use('/api/analytics', analyticsRouter);
app.use('/api/tasks', tasksRouter);
app.use((request, response) => {
  response.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
});
app.use(errorHandler);
