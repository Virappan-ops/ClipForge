import { startIngestWorker } from './ingestWorker.js';

let close;
try { close = await startIngestWorker(); }
catch (error) { console.error('Ingest worker startup failed:', error); process.exitCode = 1; }

async function shutdown() {
  if (close) await close();
  process.exit(0);
}
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
