import { startIngestWorker } from './ingestWorker.js';
import { startAnalysisWorker } from './analysisWorker.js';

let shuttingDown = false;
let closeIngest, closeAnalysis, analysisStartup, restartAnalysis;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearTimeout(restartAnalysis);
  try {
    await analysisStartup;
    await closeAnalysis?.();
  }
  finally {
    await closeIngest?.();
    process.exit(0);
  }
}

function launchAnalysis() {
  analysisStartup = startAnalysisWorker().then((close) => { closeAnalysis = close; }).catch((error) => {
    console.error('Analysis worker startup failed:', error.message);
    if (!shuttingDown) restartAnalysis = setTimeout(launchAnalysis, 5000);
  });
}

try {
  closeIngest = await startIngestWorker();
  launchAnalysis();
} catch (error) { console.error('Ingest worker startup failed:', error); process.exitCode = 1; }
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
