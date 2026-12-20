import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Asset, Edit, Short } from '../../models/shorts.js';
import { User } from '../../models/user.js';
import { Video, VideoDeletionJournal } from '../../models/media.js';
import { release } from '../../services/accountLifecycle.js';
import { checkedDirectory } from '../../config/storage.js';
import { mediaRoot } from './videos.storage.js';

// Offline only, after every API and worker has stopped. Never unlink a file on the
// strength of an intent alone: a crash can precede the exclusive file open.
export async function reconcileUploadIntent(userId, token) {
  const user = await User.findOne({_id:userId,'accountOperations.token':token}).select('+accountOperations').lean();
  const claim = user?.accountOperations.find(op=>op.token===token && op.kind==='upload');
  if (!claim && /^audio-[0-9a-f-]{36}$/.test(token)) return {status:'no_active_intent'};
  if (claim?.token.startsWith('audio-')) return reconcileAudio(userId, claim);
  if (!claim || !/^[0-9a-f-]{36}\.(mp4|webm|mov|mkv)$/i.test(claim.file)) throw new Error('Missing owned upload intent');
  if (claim.fileRoot !== path.resolve(mediaRoot)) throw new Error('Upload storage root requires offline verification');
  checkedDirectory(mediaRoot);
  const filePath = path.join(mediaRoot,claim.file);
  const journal = await VideoDeletionJournal.exists({userId,operationType:'upload_rollback',filePaths:filePath});
  const video = await Video.exists({userId,filePath});
  if (!video && !journal) {
    try {
      await lstat(filePath);
      return {status:'needs_review',filePath}; // Preserve partial for offline inspection/isolation.
    } catch (error) { if (error.code!=='ENOENT') throw error; }
  }
  await release(userId,token);
  return {status:journal?'journal':video?'accepted':'absent'};
}

async function reconcileAudio(userId, claim) {
  const match = /^([0-9a-f-]{36})\.(?:mp3|wav|m4a|aac|ogg|flac)$/.exec(claim.file);
  if (!match || !/^[a-f0-9]{24}$/.test(claim.audioAssetId) || (claim.derivedFile !== undefined && !new RegExp('^' + claim.audioAssetId + '-[a-f0-9]{16}-audio\\.wav$').test(claim.derivedFile)) || claim.fileRoot !== path.resolve(mediaRoot)) {
    throw new Error('Audio intent paths require offline verification');
  }
  checkedDirectory(mediaRoot);
  const paths = [claim.file, claim.derivedFile].filter(Boolean).map(name => path.join(mediaRoot, name));
  const stats = await Promise.all(paths.map(file => lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  })));
  const asset = await Asset.findOne({userId, _id:claim.audioAssetId}).readConcern('majority').lean();
  if (asset) {
    if (asset.status !== 'ready' || asset.path !== paths[0] || asset.audioPath !== paths[1]) return {status:'needs_review'};
    for (const [index, expected] of [asset.meta?.sha256, asset.meta?.waveHash].entries()) {
      if (!stats[index]?.isFile() || stats[index].nlink !== 1 ||
          stats[index].size !== [asset.meta.size, asset.meta.waveSize][index]) return {status:'needs_review'};
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(paths[index])) digest.update(chunk);
      if (digest.digest('hex') !== expected) return {status:'needs_review'};
    }
  } else {
    const ref = 'audio:' + claim.audioAssetId;
    if (stats.some(Boolean) || await Edit.exists({userId,'edl.assets.path':ref}) ||
        await Short.exists({userId,'editSave.edl.assets.path':ref})) return {status:'needs_review'};
  }
  await release(userId,claim.token);
  return {status:asset?'accepted':'absent'};
}
