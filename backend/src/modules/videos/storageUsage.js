import path from 'node:path';
import { lstat, realpath, statfs } from 'node:fs/promises';
import { storage } from '../../config/storage.js';
import { Video } from '../../models/media.js';
import { Short } from '../../models/shorts.js';

export async function storageUsage(user) {
  const disk = await statfs(storage.root);
  const uploads = path.join(storage.root,'uploads');
  const seen = new Set();
  let bytes = 0;
  async function count(file, directory) {
    if (!file || path.dirname(file) !== directory || seen.has(file)) return;
    seen.add(file);
    try {
      if (path.relative(file,await realpath(file))) return;
      const stat = await lstat(file);
      if (stat.isFile() && stat.nlink === 1) bytes += stat.size;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for await (const video of Video.find({userId:user._id}).select('filePath proxyPath thumbPath stripPaths audioPath').lean().cursor()) {
    for (const file of [video.filePath, video.proxyPath, video.thumbPath, video.audioPath, ...(video.stripPaths || [])]) {
      await count(file,uploads);
    }
  }
  for await (const short of Short.find({userId:user._id,status:'ready'}).select('renderPath').lean().cursor()) {
    await count(short.renderPath,path.join(storage.root,'renders',user.id,String(short._id)));
  }
  if (/^[a-f0-9-]{36}$/i.test(user.customAvatar || '')) {
    const directory = path.join(storage.root,'avatars');
    await count(path.join(directory,user.id+'-'+user.customAvatar+'.png'),directory);
  }
  return { managedBytes: bytes, diskBytes: disk.blocks * disk.bsize, freeBytes: disk.bavail * disk.bsize,
    serverExport: Boolean(storage.destination) };
}
