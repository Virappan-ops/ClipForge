import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
config({ path: path.join(repo, '.env'), quiet: true });
const defaultRoot = path.join(repo, 'media');

export function checkedDirectory(directory) {
  const actual = fs.realpathSync.native(directory);
  if (path.relative(directory, actual) || !fs.statSync(actual).isDirectory()) {
    throw new Error('Storage requires an existing directory without redirected paths');
  }
  fs.accessSync(actual, fs.constants.R_OK | fs.constants.W_OK);
  return directory;
}
function contains(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || !(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel));
}
function location(value) {
  if (!path.isAbsolute(value) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(value)) ||
      value.split(/[\\/]/).includes('..')) throw new Error('Storage requires a local absolute path');
  const dir = path.resolve(value);
  if (dir === path.parse(dir).root || contains(repo, dir) || contains(dir, repo)) {
    throw new Error('Custom storage must be a dedicated directory outside the application');
  }
  return checkedDirectory(dir);
}
export function storageLocations(media, exports, { hosted = process.env.NODE_ENV === 'production', scratch = process.env.MEDIA_SCRATCH_ROOT } = {}) {
  if (hosted && (!media || path.resolve(repo, media) === defaultRoot)) throw new Error('Production MEDIA_ROOT must be explicitly configured outside the application');
  if (hosted && exports) throw new Error('Production server export copies are disabled; leave CLIPFORGE_EXPORT_ROOT empty');
  const root = !media || path.resolve(repo, media) === defaultRoot ? defaultRoot : location(media);
  const destination = exports ? location(exports) : null;
  if (destination && (contains(root, destination) || contains(destination, root))) {
    throw new Error('Managed storage and exports must be separate directories');
  }
  for (const name of ['uploads','quarantine','renders','avatars']) {
    const child = path.join(root,name);
    if (fs.lstatSync(child,{throwIfNoEntry:false})) checkedDirectory(child);
  }
  if (hosted) {
    if (!scratch || !path.isAbsolute(scratch) || scratch.split(/[\\/]/).includes('..')) throw new Error('Production MEDIA_SCRATCH_ROOT must be an existing absolute managed directory');
    const target = path.resolve(scratch);
    const relative = path.relative(root, target);
    if (!relative || !contains(root, target) || ['uploads','quarantine','renders','avatars'].includes(relative.split(path.sep)[0].toLowerCase())) {
      throw new Error('MEDIA_SCRATCH_ROOT must be a separate directory within MEDIA_ROOT');
    }
    checkedDirectory(root);
    let current = root;
    for (const part of relative.split(path.sep)) { current = path.join(current, part); checkedDirectory(current); }
    if (fs.statSync(root).dev !== fs.statSync(target).dev) throw new Error('Managed scratch must use the media filesystem');
    return { root, destination, scratch: target };
  }
  return { root, destination };
}
export const storage = storageLocations(process.env.MEDIA_ROOT, process.env.CLIPFORGE_EXPORT_ROOT);
