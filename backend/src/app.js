import express from 'express';
import { env } from './config/env.js';
import { getHealth } from './services/dependencies.js';

export const app = express();

app.get('/health', async (request, response) => {
  if (request.get('origin') === env.frontendOrigin) {
    response.set('Access-Control-Allow-Origin', env.frontendOrigin);
    response.set('Vary', 'Origin');
  }
  const health = await getHealth();
  response.status(health.status === 'up' ? 200 : 503).json(health);
});
