import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HttpError } from '../../utils/httpError.js';
import { originalPath } from '../shorts/shorts.media.js';
import templates from './thumbnail-templates.json' with { type: 'json' };

export const logoInputLimit = 1024 * 1024;
export const logoLimit = 512 * 1024;
const signature = Buffer.from('89504e470d0a1a0a','hex');
const font = String.raw`fontfile=C\\:/Windows/Fonts/arialbd.ttf`;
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
  const directory = await mkdtemp(path.join(tmpdir(),'clipforge-brand-'));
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

function contrastingText(hex) {
  const [red,green,blue] = rgb(hex).map(channel => {
    const srgb = channel/255;
    return srgb <= .04045 ? srgb/12.92 : ((srgb+.055)/1.055)**2.4;
  });
  const luminance = .2126*red + .7152*green + .0722*blue;
  const blackContrast = (luminance+.05)/.05;
  const whiteContrast = 1.05/(luminance+.05);
  return blackContrast >= whiteContrast ? 'black' : 'white';
}

function differentBands(first,second) {
  const right = rgb(second);
  return rgb(first).some((channel,index) => Math.abs(channel-right[index]) >= 48);
}

function templateGraph(template,colors,title) {
  const [accent,secondary] = colors.map(color => '0x'+color);
  const box = (x,y,w,h,c) => ['drawbox=x='+x,'y='+y,'w='+w,'h='+h,'color='+c,'t=fill'].join(':');
  const size = Math.min(48,Math.floor(1100/Math.max(...title.split('\n').map(line => [...line].length))));
  const headline = (y,color) => 'drawtext='+font+':textfile=title.txt:expansion=none:fix_bounds=1:fontcolor='+color+
    ':fontsize='+size+':line_spacing=8:x=(w-text_w)/2:y='+y;
  switch (template) {
    case 'clutch': return [box(0,480,1280,240,'black@0.76'),box(48,525,10,143,accent),headline(536,'white')];
    case 'highlight': return [box(0,0,1280,176,accent),headline(30,contrastingText(colors[0]))];
    case 'versus': return [box(0,0,125,720,accent+'@0.85'),box(1155,0,125,720,secondary+'@0.85'),
      box(0,526,1280,194,'black@0.76'),'drawtext='+font+':text=VS:fontcolor=white:borderw=4:fontsize=84:x=(w-text_w)/2:y=290',
      headline(565,'white')];
    default: throw new HttpError(400,'INVALID_TEMPLATE','Unknown thumbnail template');
  }
}

export function thumbnailTitle(text) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length > 2 || lines.some(line => !line.trim() || [...line].length > 38 || /\p{Cc}/u.test(line))) {
    throw new HttpError(400,'INVALID_TITLE','Use one or two nonempty lines, up to 38 characters each');
  }
  return lines.map(line => line.trim()).join('\n');
}

export async function generateThumbnail(video,{ seconds,template,title,colors },signal) {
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
  const palette = [colors?.[0] ?? preset.colors[0],colors?.[1] ?? preset.colors[1]];
  if (template === 'versus' && !differentBands(...palette)) {
    palette[1] = differentBands(palette[0],preset.colors[1]) ? preset.colors[1] :
      contrastingText(palette[0]) === 'black' ? '000000' : 'FFFFFF';
  }
  await lstat('C:/Windows/Fonts/arialbd.ttf').catch(error => {
    throw new Error('Thumbnail rendering requires installed Arial Bold in C:/Windows/Fonts',{cause:error});
  });
  return workspace(async directory => {
    const headline = thumbnailTitle(title);
    await writeFile(path.join(directory,'title.txt'),headline,{flag:'wx'});
    const graph = ['scale=1280:720:force_original_aspect_ratio=increase','crop=1280:720','setsar=1',
      ...templateGraph(template,palette,headline)].join(',');
    const { stdout:png } = await run('ffmpeg',['-v','error','-xerror','-ss',String(seconds),
      '-protocol_whitelist','file','-format_whitelist','mov,matroska,webm','-i',source,'-map','0:'+picture.index,
      '-frames:v','1','-vf',graph,'-pix_fmt','rgb24','-c:v','png','-f','image2pipe','pipe:1'],directory,signal,4*1024*1024);
    const {width,height} = pngDimensions(png);
    if (width !== 1280 || height !== 720) throw new Error('Thumbnail output failed PNG dimension verification');
    return png;
  });
}
