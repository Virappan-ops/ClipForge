import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkedDirectory, storage, storageLocations } from '../config/storage.js';

export async function createMediaScratch(prefix, { hosted = process.env.NODE_ENV === 'production',
  root = storage.root, scratch = storage.scratch } = {}) {
  if (!/^[a-z][a-z0-9-]{1,63}-$/.test(prefix)) throw new Error('Invalid scratch prefix');
  if (!hosted) return mkdtemp(path.join(tmpdir(), prefix));
  // Recheck every ancestor for each operation, not just at process startup.
  const verified = storageLocations(root, null, { hosted: true, scratch });
  const directory = await mkdtemp(path.join(verified.scratch, prefix));
  checkedDirectory(directory);
  return directory;
}
