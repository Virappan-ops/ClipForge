import { startIngestWorker } from './ingestWorker.js';
import { startAnalysisWorker } from './analysisWorker.js';
import { startRenderWorker } from './renderWorker.js';
import { startPublishWorker } from './publishWorker.js';
import { startMetricsWorker } from './metricsWorker.js';
import { validateProductionSettings } from '../config/production.js';

for (const feature of validateProductionSettings()) console.warn(`${feature} is not configured; feature unavailable`);

let shuttingDown = false;
let closeIngest;
const startups = new Set(), timers = new Set(), closers = [];
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const timer of timers) clearTimeout(timer);
  try {
    await Promise.allSettled(startups);
    await Promise.allSettled(closers.map(close => close()));
  }
  finally {
    await closeIngest?.();
    process.exit(0);
  }
}

function launch(start) {
  const startup = start().then(close => closers.push(close)).catch(error => {
    console.error(start.name, 'startup failed:', error.message);
    if (!shuttingDown) {
      const timer = setTimeout(() => { timers.delete(timer); launch(start); }, 5000);
      timers.add(timer);
    }
  });
  startups.add(startup);
  void startup.finally(() => startups.delete(startup));
}

try {
  closeIngest = await startIngestWorker();
  launch(startAnalysisWorker);
  launch(startRenderWorker);
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI &&
      process.env.TOKEN_ENC_KEY) {
    launch(startPublishWorker);
    launch(startMetricsWorker);
  }
} catch (error) { console.error('Ingest worker startup failed:', error); process.exitCode = 1; }
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
