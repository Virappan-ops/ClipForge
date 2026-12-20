import { app } from './app.js';
import { env } from './config/env.js';
import mongoose from 'mongoose';
import { closeDependencies, connectDependencies } from './services/dependencies.js';
import { closeEventTicketStore } from './modules/events/events.tickets.js';
import { resumeDeletingAccounts } from './modules/auth/accountDeletion.js';
import { migrateShortMomentIndex } from './models/shorts.js';
import { validateProductionSettings } from './config/production.js';

for (const feature of validateProductionSettings()) console.warn(`${feature} is not configured; feature unavailable`);

const server = app.listen(env.port, env.host, () => {
  console.log(`Backend listening on ${env.host}:${env.port}`);
});

void connectDependencies({ required: env.nodeEnv === 'production' })
  .then(async () => {
    if (mongoose.connection.readyState !== 1) {
      throw new Error('MongoDB connection is not ready for startup migration');
    }
    await migrateShortMomentIndex();
    await resumeDeletingAccounts();
  })
  .catch(async (error) => {
    console.error('Startup initialization failed (failing closed):', error?.message || error);
    process.exitCode = 1;
    clearInterval(deletionResumeTimer);
    await closeDependencies().catch(() => {});
    await closeEventTicketStore().catch(() => {});
    server.close(() => process.exit(1));
  });
const deletionResumeTimer = setInterval(() => {
  void resumeDeletingAccounts().catch(() => {});
}, 30_000);
deletionResumeTimer.unref();

function shutdown() {
  clearInterval(deletionResumeTimer);
  server.close(async () => {
    await closeDependencies();
    await closeEventTicketStore();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
