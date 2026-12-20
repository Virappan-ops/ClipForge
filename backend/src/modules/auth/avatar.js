import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createMediaScratch } from '../../services/mediaScratch.js';
import path from 'node:path';
import { promisify } from 'node:util';
import { Router } from 'express';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import multer from 'multer';
import { User } from '../../models/user.js';
import { HttpError } from '../../utils/httpError.js';
import { mediaRoot } from '../videos/videos.storage.js';
import { publicUser } from './auth.service.js';

const exec = promisify(execFile);
const limit = 5 * 1024 * 1024;
const normalizedLimit = 2 * 1024 * 1024;
const invalid = () => new HttpError(422, 'INVALID_AVATAR', 'Choose a valid JPEG, PNG or WebP image up to 4096 × 4096 pixels');
const missing = () => new HttpError(404, 'AVATAR_NOT_FOUND', 'Profile picture unavailable');
const upload = multer({storage:multer.memoryStorage(), limits:{fileSize:limit + 1, files:1, fields:0, parts:2}}).single('avatar');

function imageFormat(bytes) {
  if (bytes.subarray(0,3).equals(Buffer.from('ffd8ff','hex'))) return 'jpeg_pipe';
  if (bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return 'png_pipe';
  if (bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP') return 'webp_pipe';
  throw invalid();
}

export async function normalizeAvatar(bytes, { write = writeFile } = {}) {
  const format = imageFormat(bytes);
  const directory = await createMediaScratch('clipforge-avatar-');
  const options = {cwd:directory, shell:false, windowsHide:true, timeout:10000, maxBuffer:normalizedLimit};
  try {
    await write(path.join(directory,'input'),bytes,{flag:'wx'});
    const input = ['-v','error','-protocol_whitelist','file','-f',format];
    const {stdout} = await exec('ffprobe',[...input,'-max_pixels','16777216','-show_entries','stream=width,height','-of','json','input'],options);
    const {width,height} = JSON.parse(stdout).streams?.[0] ?? {};
    if (!Number.isInteger(width) || !Number.isInteger(height) || Math.min(width,height)<1 || Math.max(width,height)>4096) throw invalid();
    const {stdout:png} = await exec('ffmpeg',[...input,'-xerror','-threads','1','-max_pixels','16777216',
      '-err_detect','crccheck+explode','-i','input','-frames:v','1','-map_metadata','-1',
      '-vf','scale=min(512\\,iw):min(512\\,ih):force_original_aspect_ratio=decrease,format=rgba',
      '-c:v','png','-threads','1','-f','image2pipe','pipe:1'],{...options,encoding:'buffer'});
    if (!png.length) throw invalid();
    return png;
  } catch (error) {
    if (error.code === 'ENOSPC' || error.code === 'EDQUOT') throw error;
    if (error.code==='ENOENT') throw new HttpError(503,'AVATAR_PROCESSING_UNAVAILABLE','Image processing is unavailable');
    if (error instanceof HttpError) throw error;
    throw invalid();
  } finally {
    await rm(path.join(directory,'input'),{force:true});
    await rmdir(directory);
  }
}

function filename(root,owner,key) {
  if (!/^[a-f0-9]{24}$/.test(owner) || !/^[a-f0-9-]{36}$/.test(key)) throw missing();
  return path.join(root,owner+'-'+key+'.png');
}

export function avatarRoutes(root = path.resolve(mediaRoot,'..','avatars')) {
  const router = Router();
  const avatarReadLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    keyMode: 'user-or-ip',
    message: { error: { code: 'RATE_LIMITED', message: 'Too many profile picture requests' } },
  });
  async function checkRoot(create = false) {
    if (create) await mkdir(root,{recursive:true});
    if (path.relative(root,await realpath(root))) throw missing();
  }
  async function discard(owner,key) {
    if (!key) return;
    try { await checkRoot(); await unlink(filename(root,owner,key)); }
    catch (error) { if (error.code!=='ENOENT') console.error('Avatar file cleanup failed'); }
  }

  router.get('/avatar/:key', avatarReadLimiter, async (req,res)=>{
    const owner=req.user.id, key=req.params.key;
    if (key!==req.user.customAvatar) throw missing();
    let handle;
    try {
      await checkRoot();
      const file=filename(root,owner,key);
      const before=await lstat(file,{bigint:true});
      if (!before.isFile() || before.nlink!==1n || before.size>BigInt(normalizedLimit)) throw missing();
      handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW ?? 0));
      const current=await handle.stat({bigint:true});
      if (!current.isFile() || current.nlink!==1n || before.ino!==current.ino || before.dev!==current.dev || before.size!==current.size) throw missing();
      res.set('Cache-Control','private, no-store').type('png').send(await handle.readFile());
    } catch { throw missing(); }
    finally { await handle?.close(); }
  });

  router.post('/avatar', (req,res,next)=>upload(req,res,error=>{
    if (error instanceof multer.MulterError) {
      const oversized=error.code==='LIMIT_FILE_SIZE';
      return next(new HttpError(oversized?413:400,'INVALID_AVATAR',oversized?'Profile picture exceeds 5 MiB':'Upload exactly one profile picture'));
    }
    next(error);
  }), async (req,res)=>{
    if (!req.file) throw invalid();
    if (req.file.size>limit) throw new HttpError(413,'INVALID_AVATAR','Profile picture exceeds 5 MiB');
    const png=await normalizeAvatar(req.file.buffer), owner=req.user.id, key=randomUUID();
    await checkRoot(true);
    const file=filename(root,owner,key);
    const handle=await open(file,'wx',0o600);
    try { await handle.writeFile(png); }
    catch (error) { await handle.close(); await discard(owner,key); throw error; }
    await handle.close();
    // A failed database acknowledgement may hide a committed pointer. Keep the candidate in that case.
    const previous=await User.findOneAndUpdate({_id:owner},{$set:{customAvatar:key}},{returnDocument:'before',projection:'+googleSubject'});
    if (!previous) { await discard(owner,key); throw missing(); }
    await discard(owner,previous.customAvatar);
    res.json({user:publicUser({...previous.toObject(),customAvatar:key})});
  });

  router.post('/avatar/remove',async(req,res)=>{
    const owner=req.user.id;
    const previous=await User.findOneAndUpdate({_id:owner},{$unset:{customAvatar:1}},{returnDocument:'before',projection:'+googleSubject'});
    if (!previous) throw missing();
    await discard(owner,previous.customAvatar);
    res.json({user:publicUser({...previous.toObject(),customAvatar:null})});
  });
  return router;
}
