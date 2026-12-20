import { User } from '../../models/user.js';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { assertStoredPath, isActiveUpload, mediaRoot } from './videos.storage.js';
import { hasAnyJournalReference, hasAnyVideoReference } from './videos.references.js';

const defaultGraceMs = 24 * 60 * 60 * 1000;

async function statIfPresent(filePath, readInfo) {
  try {
    return await readInfo(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// Discovery only. An operator must recheck DB and filesystem state offline before any removal.
export async function discoverUnjournaledUploads({ graceMs = defaultGraceMs, now = Date.now(), readInfo = lstat } = {}) {
  if (!Number.isSafeInteger(graceMs) || graceMs < 0 || !Number.isFinite(now)) {
    throw new Error('Invalid orphan discovery interval');
  }
  const candidates = [];
  const entries = await readdir(mediaRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = path.join(mediaRoot, entry.name);
    assertStoredPath(filePath);
    if (isActiveUpload(filePath)) continue;
    const info = await statIfPresent(filePath, readInfo);
    if (!info?.isFile() || now - info.mtimeMs < graceMs) continue;
    if (await User.exists({accountOperations:{$elemMatch:{kind:'upload',$or:[{file:entry.name},{derivedFile:entry.name}]}}})) continue;
    if (await hasAnyVideoReference(filePath) || await hasAnyJournalReference(filePath)) continue;
    // Repeat the cheap local checks in case a writer touched the file during DB scans.
    const latest = await statIfPresent(filePath, readInfo);
    if (!latest?.isFile() || isActiveUpload(filePath) || now - latest.mtimeMs < graceMs ||
        latest.dev !== info.dev || latest.ino !== info.ino || latest.ctimeMs !== info.ctimeMs ||
        latest.mtimeMs !== info.mtimeMs || latest.size !== info.size) continue;
    candidates.push({ filePath, size: latest.size, modifiedAt: latest.mtime });
  }
  return candidates;
}
