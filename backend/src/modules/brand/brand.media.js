import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rm, writeFile } from 'node:fs/promises';
import { createMediaScratch } from '../../services/mediaScratch.js';
import path from 'node:path';
import { HttpError } from '../../utils/httpError.js';
import { originalPath } from '../shorts/shorts.media.js';
import templates from './thumbnail-templates.json' with { type: 'json' };
import { resolveRenderFont } from './brand.fonts.js';
import {
  buildLegacyThumbnailGraph,
  buildThumbnailGraph,
  contrastingHex,
  isLegacyThumbnailRequest,
  resolveAspectDimensions,
  safeHex,
  sanitizeText,
} from './brand.render.js';

export const logoInputLimit = 1024 * 1024;
export const logoLimit = 512 * 1024;
const signature = Buffer.from('89504e470d0a1a0a','hex');
const invalidPng = () => new HttpError(422,'INVALID_PNG','Upload one valid static PNG with dimensions up to 4096×4096');
const exec = promisify(execFile);
function run(program,args,cwd,signal,maxBuffer = 1024 * 1024) {
  return exec(program,args,{cwd,signal,maxBuffer,timeout:20000,windowsHide:true,shell:false,encoding:'buffer'});
}

export function pngDimensions(bytes) {
  if (bytes.length < 45 || !bytes.subarray(0,8).equals(signature) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii',12,16) !== 'IHDR') throw invalidPng();
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width > 4096 || height > 4096) throw invalidPng();
  let imageData = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + size + 12;
    if (end > bytes.length) throw invalidPng();
    const type = bytes.toString('ascii',offset+4,offset+8);
    if (['acTL','fcTL','fdAT'].includes(type)) throw invalidPng();
    if (type === 'IDAT') imageData = true;
    if (type === 'IEND' && size === 0 && end === bytes.length && imageData) return {width,height};
    offset = end;
  }
  throw invalidPng();
}

async function workspace(task) {
  const directory = await createMediaScratch('clipforge-brand-');
  try { return await task(directory); }
  finally { await rm(directory,{recursive:true,force:true}); }
}

export async function normalizeLogo(bytes,signal) {
  if (bytes.length > logoInputLimit) throw new HttpError(413,'LOGO_TOO_LARGE','Logo exceeds 1 MiB');
  const { width,height } = pngDimensions(bytes);
  const ratio = Math.min(1,512/Math.max(width,height));
  return workspace(async directory => {
    await writeFile(path.join(directory,'input.png'),bytes,{flag:'wx'});
    let png;
    try {
      ({ stdout:png } = await run('ffmpeg',['-v','error','-xerror','-protocol_whitelist','file',
        '-f','png_pipe','-err_detect','crccheck+explode','-i','input.png','-frames:v','1',
        '-vf','scale='+Math.max(1,Math.round(width*ratio))+':'+Math.max(1,Math.round(height*ratio))+',format=rgba',
        '-c:v','png','-f','image2pipe','pipe:1'],directory,signal,2*1024*1024));
    } catch (error) {
      if (signal?.aborted || error.code === 'ENOENT') throw error;
      throw invalidPng();
    }
    if (png.length > logoLimit) throw new HttpError(413,'LOGO_TOO_LARGE','Normalized logo exceeds 512 KiB');
    pngDimensions(png);
    return png;
  });
}

function rgb(hex) {
  return hex.match(/../g).map(channel => Number.parseInt(channel,16));
}

function differentBands(first,second) {
  const right = rgb(safeHex(second));
  return rgb(safeHex(first)).some((channel,index) => Math.abs(channel-right[index]) >= 48);
}

export function thumbnailTitle(text, { legacy = true } = {}) {
  const lines = text.trim().split(/\r?\n/);
  const maxLines = legacy ? 2 : 3;
  const maxChars = legacy ? 38 : 100;
  if (lines.length > maxLines || lines.some(line => !line.trim() || [...line].length > maxChars || /\p{Cc}/u.test(line))) {
    throw new HttpError(400,'INVALID_TITLE', legacy
      ? 'Use one or two nonempty lines, up to 38 characters each'
      : 'Use one to three nonempty lines, up to 100 characters each');
  }
  return lines.map(line => sanitizeText(line)).join('\n');
}

export async function generateThumbnail(video, options, signal, rawBody = options) {
  const { seconds, template, title, colors } = options;
  const legacy = isLegacyThumbnailRequest(options, rawBody);
  const source = await originalPath(video);
  const { stdout } = await run('ffprobe',['-v','error','-protocol_whitelist','file','-format_whitelist','mov,matroska,webm',
    '-show_streams','-show_format','-of','json',source],undefined,signal);
  const info = JSON.parse(stdout);
  const picture = info.streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const duration = Number(info.format.duration);
  const start = Number(picture?.start_time ?? 0)-Number(info.format.start_time ?? 0);
  const videoEnd = start + Number(picture?.duration);
  if (!picture || !Number.isFinite(duration) || seconds < Math.max(start,0) ||
      seconds >= duration || (Number.isFinite(videoEnd) && seconds >= videoEnd)) {
    throw new HttpError(422,'INVALID_FRAME_TIME','Frame time is outside the source video');
  }
  const preset = templates[template];
  if (!preset) throw new HttpError(400,'INVALID_TEMPLATE','Unknown thumbnail template');
  const palette = [colors?.[0] ?? preset.colors[0],colors?.[1] ?? preset.colors[1]];
  if (template === 'versus' && !differentBands(...palette)) {
    palette[1] = differentBands(palette[0],preset.colors[1]) ? preset.colors[1] :
      contrastingHex(palette[0]) === '000000' ? '000000' : 'FFFFFF';
  }
  await resolveRenderFont(options.headlineFont || 'Inter', options.headlineWeight ?? 700);
  const { width: targetW, height: targetH } = legacy
    ? { width: 1280, height: 720 }
    : resolveAspectDimensions(options.aspectRatio || '9:16');

  return workspace(async directory => {
    const headline = thumbnailTitle(title, { legacy });
    let ffmpegArgs;
    if (legacy) {
      const graph = await buildLegacyThumbnailGraph(template, palette, headline, directory);
      ffmpegArgs = ['-v','error','-xerror','-ss',String(seconds),
        '-protocol_whitelist','file','-format_whitelist','mov,matroska,webm','-i',source,'-map','0:'+picture.index,
        '-frames:v','1','-vf',graph,'-pix_fmt','rgb24','-c:v','png','-f','image2pipe','pipe:1'];
    } else {
      const composed = await buildThumbnailGraph({
        width: targetW,
        height: targetH,
        options: { ...options, title: headline },
        colors: palette,
        watermark: options.watermark,
      });
      for (const item of composed.textFiles) {
        await writeFile(path.join(directory, item.file), item.content, { flag: 'wx' });
      }
      if (options.watermark?.png?.length) {
        await writeFile(path.join(directory, 'watermark.png'), options.watermark.png, { flag: 'wx' });
      }
      const hasWm = Boolean(options.watermark?.png?.length);
      const filterInputGraph = composed.filterComplex.replaceAll('[0:v]', `[0:${picture.index}]`);
      ffmpegArgs = ['-v','error','-xerror','-ss',String(seconds),
        '-protocol_whitelist','file','-format_whitelist','mov,matroska,webm','-i',source,
        ...(hasWm ? composed.extraInputs : []),
        '-filter_complex', filterInputGraph,
        '-map', composed.outputPad,
        '-frames:v','1','-pix_fmt','rgb24','-c:v','png','-f','image2pipe','pipe:1'];
    }
    const { stdout:png } = await run('ffmpeg', ffmpegArgs, directory, signal, 16 * 1024 * 1024);
    const {width,height} = pngDimensions(png);
    if (width !== targetW || height !== targetH) throw new Error('Thumbnail output failed PNG dimension verification');
    return png;
  });
}
