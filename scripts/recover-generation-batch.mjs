import { execFileSync } from 'node:child_process';
import mongoose from 'mongoose';
import { env } from '../backend/src/config/env.js';
import { recoverBatchOffline } from '../backend/src/modules/shorts/batch.recovery.js';

const [owner, batch, token, confirmation] = process.argv.slice(2);
if (![owner, batch].every(id => /^[a-f0-9]{24}$/.test(id ?? '')) || !token ||
    confirmation !== '--all-api-executors-stopped') {
  throw new Error('Usage: node scripts/recover-generation-batch.mjs OWNER_ID BATCH_ID OBSERVED_EXECUTOR_TOKEN --all-api-executors-stopped. Stop ALL API executors, including other hosts, first. Never use while an executor may resume.');
}
async function verifyStopped() {
  if (process.platform !== 'win32') throw new Error('This offline verifier requires Windows');
  const command = "@(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.Name -match '^(node|nodejs|bun|deno)\\.exe$' } | Select-Object -ExpandProperty ProcessId) | ConvertTo-Json -Compress";
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
  const pids = output ? [JSON.parse(output)].flat() : [];
  if (!pids.includes(process.pid) || pids.some(pid => pid !== process.pid)) {
    throw new Error('Other JavaScript executors are present or process inspection is incomplete. Stop services before recovery.');
  }
}
await verifyStopped();
await mongoose.connect(env.mongoUri, { serverSelectionTimeoutMS: 5000 });
try { console.log(JSON.stringify(await recoverBatchOffline(owner, batch, token, verifyStopped))); }
finally { await mongoose.disconnect(); }
