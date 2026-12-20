import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, unlink } from 'node:fs/promises';
import { checkedDirectory, storage } from '../../config/storage.js';
import { HttpError } from '../../utils/httpError.js';

export async function copyExport(source, short, destination = storage.destination, { copy = copyFile, remove = unlink } = {}) {
  if (process.env.NODE_ENV === 'production') throw new HttpError(409, 'EXPORT_DISABLED', 'Server export copies are disabled in hosted mode; use authenticated download');
  if (!destination) throw new HttpError(409, 'EXPORT_DISABLED', 'Server export folder is not configured');
  if (![short.userId, short._id].every(id => /^[a-f0-9]{24}$/.test(String(id))) ||
      !Number.isSafeInteger(short.delivery) || short.delivery < 0) throw new Error('Invalid export identity');
  checkedDirectory(destination);
  const directory = path.join(destination,String(short.userId));
  await mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; });
  checkedDirectory(directory);
  const name = short._id + '-' + short.delivery + '.mp4';
  const temp = path.join(directory,randomUUID() + '.partial');
  let copied = false, owned = true;
  try {
    await copy(source,temp,constants.COPYFILE_EXCL);
    copied = true;
    await link(temp,path.join(directory,name));
  } catch (error) {
    if (error.code === 'EEXIST' && !copied) owned = false;
    if (error.code === 'EEXIST') throw new HttpError(409,'EXPORT_EXISTS','A copy already exists for this delivery');
    throw error;
  } finally { if (owned) await remove(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  return name;
}
