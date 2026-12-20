import fs from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

const linuxDirectories = ['/usr/share/fonts/truetype/liberation2', '/usr/share/fonts/truetype/liberation',
  '/usr/share/fonts/liberation-sans', '/usr/share/fonts/truetype/dejavu'];

export function fontDirectory() {
  const directory = process.env.FONT_DIRECTORY || (process.platform === 'win32' ? 'C:/Windows/Fonts' :
    linuxDirectories.find(p => fs.existsSync(p)) || linuxDirectories[0]);
  if (!path.isAbsolute(directory) || /['";[\],=\p{Cc}]/u.test(directory) || directory.split(/[\\/]/).includes('..')) {
    throw new Error('FONT_DIRECTORY must be a trusted absolute directory without filter delimiters');
  }
  return directory;
}

export function fontFilterPath(value) {
  return value.replaceAll('\\', '/').replaceAll(':', String.raw`\\:`);
}

export const fontsDirectoryOption = () => 'fontsdir=' + fontFilterPath(fontDirectory());

export async function trustedFontFile(fileName) {
  if (path.basename(fileName) !== fileName || !/^[A-Za-z0-9_.-]+\.(ttf|otf)$/i.test(fileName)) return null;
  const directory = path.resolve(fontDirectory());
  try {
    if (path.relative(directory, await realpath(directory)) !== '' || !(await lstat(directory)).isDirectory()) return null;
    const target = path.join(directory, fileName);
    if (path.relative(target, await realpath(target)) !== '') return null;
    const info = await lstat(target);
    if (!info.isFile() || info.size < 12 || info.size > 20 * 1024 * 1024) return null;
    const stream = await open(target, 'r');
    try {
      const signature = Buffer.alloc(4);
      await stream.read(signature, 0, 4, 0);
      if (signature.readUInt32BE() !== 0x00010000 && signature.toString('ascii') !== 'OTTO') return null;
    } finally { await stream.close(); }
    return target;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

export async function resolveCaptionFont() {
  for (const [file, family] of [['arial.ttf', 'Arial'], ['LiberationSans-Regular.ttf', 'Liberation Sans'], ['DejaVuSans.ttf', 'DejaVu Sans']]) {
    const verified = await trustedFontFile(file);
    if (verified) return { path: verified, family };
  }
  throw new Error('Caption rendering requires Arial, Liberation Sans or DejaVu Sans in the trusted FONT_DIRECTORY');
}
