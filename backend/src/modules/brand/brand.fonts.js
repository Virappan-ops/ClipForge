import path from 'node:path';
import { FONT_MAP } from '../../../../shared/brandTemplates.mjs';
import { fontDirectory, fontFilterPath, trustedFontFile } from '../../utils/fonts.js';

export const TRUSTED_FONT_DIR = fontDirectory();

/**
 * Trusted Windows TTF equivalents corresponding to the 16 bundled Google OFL fonts.
 * Prevents arbitrary filesystem font paths from ever reaching FFmpeg drawtext.
 */
const FONT_FILES = {
  'Playfair Display': { 600: 'georgia.ttf', 700: 'georgiab.ttf', default: 'georgiab.ttf' },
  'Bodoni Moda': { 600: 'BOD_B.TTF', 700: 'BOD_BLAR.TTF', default: 'BOD_B.TTF' },
  Inter: { 400: 'segoeui.ttf', 600: 'seguisb.ttf', 700: 'segoeuib.ttf', default: 'segoeuib.ttf' },
  'DM Sans': { 400: 'calibri.ttf', 500: 'calibrib.ttf', 700: 'calibrib.ttf', default: 'calibrib.ttf' },
  Manrope: { 500: 'bahnschrift.ttf', 700: 'bahnschrift.ttf', default: 'bahnschrift.ttf' },
  'Space Grotesk': { 500: 'GOTHIC.TTF', 700: 'GOTHICB.TTF', default: 'GOTHICB.TTF' },
  Outfit: { 400: 'GOTHIC.TTF', 600: 'GOTHICB.TTF', 700: 'GOTHICB.TTF', default: 'GOTHICB.TTF' },
  Anton: { 400: 'impact.ttf', default: 'impact.ttf' },
  'Bebas Neue': { 400: 'AGENCYB.TTF', default: 'AGENCYB.TTF' },
  Syne: { 700: 'seguibl.ttf', 800: 'seguibl.ttf', default: 'seguibl.ttf' },
  'Plus Jakarta Sans': { 500: 'segoeui.ttf', 700: 'segoeuib.ttf', default: 'segoeuib.ttf' },
  'Barlow Condensed': { 600: 'ARIALNB.TTF', 700: 'ARIALNB.TTF', default: 'ARIALNB.TTF' },
  'Archivo Black': { 400: 'ariblk.ttf', default: 'ariblk.ttf' },
  Sora: { 500: 'trebuc.ttf', 700: 'trebucbd.ttf', default: 'trebucbd.ttf' },
  Montserrat: { 600: 'GOTHICB.TTF', 700: 'GOTHICB.TTF', default: 'GOTHICB.TTF' },
  Caveat: { 600: 'segoesc.ttf', 700: 'segoescb.ttf', default: 'segoescb.ttf' },
};

const ASS_FAMILIES = {
  'Playfair Display': 'Georgia',
  'Bodoni Moda': 'Bodoni MT',
  Inter: 'Segoe UI',
  'DM Sans': 'Calibri',
  Manrope: 'Bahnschrift',
  'Space Grotesk': 'Century Gothic',
  Outfit: 'Century Gothic',
  Anton: 'Impact',
  'Bebas Neue': 'Agency FB',
  Syne: 'Segoe UI Black',
  'Plus Jakarta Sans': 'Segoe UI',
  'Barlow Condensed': 'Arial Narrow',
  'Archivo Black': 'Arial Black',
  Sora: 'Trebuchet MS',
  Montserrat: 'Century Gothic',
  Caveat: 'Segoe Script',
};

const FALLBACK_FONTS = ['arialbd.ttf', 'arial.ttf'];

async function verifyFontFile(fileName) {
  return trustedFontFile(fileName);
}

export function formatFfmpegFontOption(fontPath) {
  return 'fontfile=' + fontFilterPath(fontPath);
}

export async function resolveRenderFont(fontId = 'Inter', weight = 700) {
  const canonicalId = Object.hasOwn(FONT_MAP, fontId) ? fontId : 'Inter';
  const entry = FONT_FILES[canonicalId] ?? FONT_FILES.Inter;
  const stem = canonicalId.replaceAll(' ', '');
  const native = process.platform === 'win32' ? [] : [
    `${stem}-${weight >= 600 ? 'Bold' : 'Regular'}.ttf`, `${stem}.ttf`,
  ];
  const candidates = [
    ...native,
    entry[weight],
    entry.default,
    ...FALLBACK_FONTS,
    ...(weight >= 600 ? ['LiberationSans-Bold.ttf', 'DejaVuSans-Bold.ttf'] : []),
    'LiberationSans-Regular.ttf', 'DejaVuSans.ttf',
  ].filter(Boolean);
  for (const name of candidates) {
    const verified = await verifyFontFile(name);
    if (verified) {
      const file = path.basename(verified);
      const liberation = file.startsWith('LiberationSans');
      const dejavu = file.startsWith('DejaVuSans');
      const fallbackUsed = liberation || dejavu || (!native.includes(file) && file !== (entry[weight] ?? entry.default));
      return {
        fontId: canonicalId,
        fileName: path.basename(verified),
        path: verified,
        option: formatFfmpegFontOption(verified),
        assFamily: liberation ? 'Liberation Sans' : dejavu ? 'DejaVu Sans' : native.includes(file) ? canonicalId :
          fallbackUsed ? 'Arial' : (ASS_FAMILIES[canonicalId] ?? 'Arial'),
        fallbackUsed,
      };
    }
  }
  throw new Error('Rendering requires a supported installed TTF/OTF font in the trusted FONT_DIRECTORY');
}
