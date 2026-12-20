import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, statfs, unlink } from 'node:fs/promises';
import { mediaFreeMb, sourceDurationLimit } from '../../config/resourceLimits.js';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { pipeline as pipelineAsync } from 'node:stream/promises';
import { promisify } from 'node:util';
import { storage as locations, checkedDirectory } from '../../config/storage.js';
import multer from 'multer';
import { exactVideoBytes } from '../../../../scripts/t20-downloader/protocol.mjs';
import { HttpError } from '../../utils/httpError.js';

import { admit, release } from '../../services/accountLifecycle.js';

const runFile = promisify(execFile);
export const mediaRoot = path.join(locations.root, 'uploads') + path.sep;
export const quarantineRoot = path.resolve(mediaRoot, '..', 'quarantine');
const allowed = new Set(['.mp4', '.mov', '.mkv', '.webm']);
const activeUploads = new Set();
const configuredLimit = Number(process.env.MAX_UPLOAD_MB || (process.env.NODE_ENV === 'production' ? 1024 : 4096)) * 1024 * 1024;
if (!Number.isSafeInteger(configuredLimit) || configuredLimit < 1) {
  throw new Error('MAX_UPLOAD_MB must be a positive size in megabytes');
}

export function assertStoredPath(filePath) {
  if (!filePath) return;
  if (path.dirname(path.resolve(filePath)) !== path.resolve(mediaRoot)) {
    throw new Error('Refusing file outside upload storage');
  }
}

export function assertQuarantinePath(filePath, operationId) {
  if (!/^[a-f\d-]{36}$/i.test(operationId)) throw new Error('Invalid operation ID');
  const directory = path.join(quarantineRoot, operationId);
  if (path.dirname(path.resolve(filePath)) !== directory ||
      path.dirname(directory) !== quarantineRoot) {
    throw new Error('Refusing file outside operation quarantine');
  }
}

export function quarantinePath(filePath, operationId) {
  assertStoredPath(filePath);
  const target = path.join(quarantineRoot, operationId, path.basename(filePath));
  assertQuarantinePath(target, operationId);
  return target;
}

export function isActiveUpload(filePath) { return activeUploads.has(path.resolve(filePath)); }
export function releaseActiveUpload(filePath) {
  if (filePath) activeUploads.delete(path.resolve(filePath));
}

export async function checkMediaSpace(directory, minimumMb = mediaFreeMb, inspect = statfs) {
  if (!minimumMb) return;
  const disk = await inspect(directory);
  if (disk.bavail * disk.bsize < minimumMb * 1024 * 1024) {
    throw new HttpError(507,'INSUFFICIENT_STORAGE','Managed media disk is below its free-space safety threshold');
  }
}

async function reserveUpload(userId,filename) {
  const token = await admit(userId,'upload',filename,path.resolve(mediaRoot));
  try {
    await mkdir(mediaRoot,{recursive:true});
    checkedDirectory(mediaRoot);
    await checkMediaSpace(mediaRoot);
    return token;
  } catch (error) {
    await release(userId,token); // The file has not been opened.
    throw error;
  }
}

export function createUpload({ maxBytes = configuredLimit, createWriteStream = fs.createWriteStream,
  unlinkFile = unlink } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid upload limit');
  const openStreams = new WeakMap();
  const storage = {
    _handleFile(request, file, callback) {
      void (async () => {
        const filename = randomUUID() + path.extname(file.originalname).toLowerCase();
        const filePath = path.join(mediaRoot, filename);
        assertStoredPath(filePath);
        file.uploadClaim = await reserveUpload(request.user._id,filename);
        file.path = filePath;
        activeUploads.add(path.resolve(filePath));
        const output = createWriteStream(filePath, { flags: 'wx' });
        openStreams.set(file, output);
        pipeline(file.stream, output, async (error) => {
          openStreams.delete(file);
          if (error) {
            releaseActiveUpload(filePath);
            try { if (error.code !== 'EEXIST') await unlinkFile(filePath); } catch (cleanupError) {
              if (cleanupError.code !== 'ENOENT') return callback(new AggregateError([error, cleanupError], 'Upload cleanup failed'));
            }
            try { await release(request.user._id,file.uploadClaim); } catch (failure) { return callback(failure); }
            return callback(error);
          }
          return callback(null, { path: filePath, filename, uploadClaim:file.uploadClaim, destination: mediaRoot, size: output.bytesWritten });
        });
      })().catch((error) => { releaseActiveUpload(file.path); callback(error); });
    },
    _removeFile(request, file, callback) {
      const filePath = file.path;
      try { assertStoredPath(filePath); } catch (error) { callback(error); return; }
      const output = openStreams.get(file);
      const remove = () => {
        unlinkFile(filePath).catch(error=>{if(error.code!=='ENOENT') throw error;})
          .then(()=>release(request.user._id,file.uploadClaim)).then(() => {
          releaseActiveUpload(filePath);
          callback(null);
        }, (error) => {
          releaseActiveUpload(filePath);
          callback(error.code === 'ENOENT' ? null : error);
        });
      };
      if (output && !output.closed) {
        output.once('close', remove);
        output.destroy();
      } else remove();
    },
  };
  return multer({
    storage,
    fileFilter: (request, file, callback) => {
      if (!allowed.has(path.extname(file.originalname).toLowerCase())) {
        return callback(new HttpError(400, 'INVALID_VIDEO', 'Unsupported video extension'));
      }
      return callback(null, true);
    },
    limits: { fileSize: maxBytes, files: 1, fields: 8, parts: 9, fieldSize: 2048 },
  }).single('video');
}

export const upload = createUpload();

export async function saveImportedVideo(source, size, signal, userId) {
  signal.throwIfAborted();
  const filePath = path.join(mediaRoot, randomUUID() + '.mp4');
  assertStoredPath(filePath);
  const uploadClaim = await reserveUpload(userId,path.basename(filePath));
  activeUploads.add(filePath);
  try {
    await pipelineAsync(exactVideoBytes(source, size), fs.createWriteStream(filePath, { flags: 'wx' }), { signal });
    return { path: filePath, size, uploadClaim };
  } catch (error) {
    releaseActiveUpload(filePath);
    if (error.code !== 'EEXIST') await removeStoredFile(filePath);
    await release(userId,uploadClaim);
    throw error;
  }
}

export function checkSourceDuration(duration, maximum = sourceDurationLimit) {
  if (maximum && duration > maximum) {
    throw new HttpError(413, 'SOURCE_TOO_LONG', 'Source exceeds the configured maximum duration of ' + maximum + ' seconds');
  }
}

export async function probeVideo(filePath, size, { imported = false } = {}) {
  let result;
  try {
    result = await runFile('ffprobe', [
      '-v', 'error', ...(imported ? ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0'] : []),
      '-show_format', '-show_streams', '-of', 'json', filePath,
    ], { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true });
  } catch {
    throw new HttpError(400, 'INVALID_VIDEO', 'File is not a readable video');
  }
  let data;
  try { data = JSON.parse(result.stdout); } catch { /* handled below */ }
  const stream = data?.streams?.find((item) => item.codec_type === 'video');
  const duration = Number(data?.format?.duration);
  if (!stream || !Number.isFinite(duration) || duration <= 0 || !stream.width || !stream.height) {
    throw new HttpError(400, 'INVALID_VIDEO', 'File needs a valid video stream and duration');
  }
  const rate = stream.avg_frame_rate || stream.r_frame_rate || '0/1';
  checkSourceDuration(duration);
  const [numerator, denominator] = rate.split('/').map(Number);
  return {
    duration, fps: denominator ? numerator / denominator : 0,
    width: stream.width, height: stream.height, vcodec: stream.codec_name,
    acodec: data.streams.find((item) => item.codec_type === 'audio')?.codec_name,
    size,
  };
}

export async function removeStoredFile(filePath, { unlinkFile = unlink } = {}) {
  if (!filePath) return;
  assertStoredPath(filePath);
  try { await unlinkFile(path.resolve(filePath)); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function removeQuarantinedFile(filePath, operationId, { unlinkFile = unlink } = {}) {
  assertQuarantinePath(filePath, operationId);
  try { await unlinkFile(path.resolve(filePath)); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
