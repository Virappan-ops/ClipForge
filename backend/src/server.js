import { app } from './app.js';
import { env } from './config/env.js';
import { closeDependencies, connectDependencies } from './services/dependencies.js';
import { closeEventTicketStore } from './modules/events/events.tickets.js';

const server = app.listen(env.port, '127.0.0.1', () => {
  console.log(`Backend listening on http://127.0.0.1:${env.port}`);
});

void connectDependencies();

function shutdown() {
  server.close(async () => {
    await closeDependencies();
    await closeEventTicketStore();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
