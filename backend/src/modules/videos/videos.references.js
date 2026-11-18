import path from 'node:path';
import { Video, VideoDeletionJournal } from '../../models/media.js';
import { assertStoredPath } from './videos.storage.js';

export function normalizedStoredPath(filePath) {
  assertStoredPath(filePath);
  return process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
}

export async function hasOtherVideoReference(filePath, excludedVideoId) {
  const normalized = normalizedStoredPath(filePath);
  // This safety-only scan must include every owner; it returns no other user's document.
  for await (const video of Video.find({}).select('_id filePath proxyPath thumbPath stripPaths audioPath').lean().cursor()) {
    if (excludedVideoId && String(video._id) === String(excludedVideoId)) continue;
    for (const candidate of [video.filePath, video.proxyPath, video.thumbPath,
      ...(video.stripPaths || []), video.audioPath]) {
      if (candidate && normalizedStoredPath(candidate) === normalized) return true;
    }
  }
  return false;
}

export async function hasAnyVideoReference(filePath) {
  return hasOtherVideoReference(filePath);
}

export async function hasAnyJournalReference(filePath) {
  const normalized = normalizedStoredPath(filePath);
  for await (const journal of VideoDeletionJournal.find({})
    .select('filePaths quarantineFiles').lean().cursor()) {
    const candidates = [...(journal.filePaths || []),
      ...(journal.quarantineFiles || []).map((file) => file.original)];
    for (const candidate of candidates) {
      if (candidate && normalizedStoredPath(candidate) === normalized) return true;
    }
  }
  return false;
}
