/**
 * Shared Thumbnail Generator styles, aspect ratios, and defaults.
 * Used by both frontend preview/controls and backend server-side validation/rendering.
 */

export const THUMBNAIL_ASPECT_RATIOS = [
  { id: '9:16', label: '9:16 (Shorts / Reels)', width: 1080, height: 1920 },
  { id: '16:9', label: '16:9 (YouTube)', width: 1280, height: 720 },
  { id: '1:1', label: '1:1 (Square)', width: 1080, height: 1080 },
];

export const ASPECT_RATIO_MAP = Object.fromEntries(THUMBNAIL_ASPECT_RATIOS.map(r => [r.id, r]));

export const THUMBNAIL_STYLES = [
  {
    id: 'cinematic',
    name: 'Cinematic',
    description: 'Dramatic vignette, moody bottom gradient scrim and fine gold editorial framing.',
    defaults: {
      headlineFont: 'Playfair Display',
      headlineWeight: 700,
      headlineSize: 64,
      textColor: '#F5F2EB',
      accentColor: '#D8A657',
      textAlign: 'center',
      textPosition: 'bottom',
      outline: false,
      shadow: true,
      overlayOpacity: 78,
      subtitle: 'Chapter III · Uncut Session',
    },
  },
  {
    id: 'gaming-hype',
    name: 'Gaming Hype',
    description: 'Electric neon side rails, bold heavy display headline and high-energy glow bar.',
    defaults: {
      headlineFont: 'Anton',
      headlineWeight: 400,
      headlineSize: 76,
      textColor: '#FFFFFF',
      accentColor: '#39FF88',
      textAlign: 'left',
      textPosition: 'bottom',
      outline: true,
      shadow: true,
      overlayOpacity: 74,
      subtitle: 'LIVE HIGHLIGHT',
    },
  },
  {
    id: 'luxury-editorial',
    name: 'Luxury Editorial',
    description: 'Fine double hairline borders, generous dark border mat and high-contrast serif type.',
    defaults: {
      headlineFont: 'Bodoni Moda',
      headlineWeight: 700,
      headlineSize: 62,
      textColor: '#F2ECE1',
      accentColor: '#CBB279',
      textAlign: 'center',
      textPosition: 'bottom',
      outline: false,
      shadow: false,
      overlayOpacity: 70,
      subtitle: 'ATELIER ARCHIVE',
    },
  },
  {
    id: 'minimal',
    name: 'Minimal',
    description: 'Clean crisp light mat with restrained geometric type and wide breathing room.',
    defaults: {
      headlineFont: 'Space Grotesk',
      headlineWeight: 700,
      headlineSize: 56,
      textColor: '#141413',
      accentColor: '#D9482B',
      textAlign: 'left',
      textPosition: 'bottom',
      outline: false,
      shadow: false,
      overlayOpacity: 20,
      subtitle: 'SESSION NOTES',
    },
  },
  {
    id: 'versus',
    name: 'Versus',
    description: 'Split contrasting duel panels, central VS emblem and bold showdown footer.',
    defaults: {
      headlineFont: 'Archivo Black',
      headlineWeight: 400,
      headlineSize: 64,
      textColor: '#FFFFFF',
      accentColor: '#135696',
      secondaryColor: '#942A46',
      textAlign: 'center',
      textPosition: 'bottom',
      outline: true,
      shadow: true,
      overlayOpacity: 78,
      subtitle: 'HEAD TO HEAD',
    },
  },
  {
    id: 'bold-impact',
    name: 'Bold Impact',
    description: 'Oversized uppercase headline, vibrant solid accent slab and stark high contrast.',
    defaults: {
      headlineFont: 'Bebas Neue',
      headlineWeight: 400,
      headlineSize: 80,
      textColor: '#111210',
      accentColor: '#F0B23B',
      textAlign: 'center',
      textPosition: 'top',
      outline: false,
      shadow: false,
      overlayOpacity: 45,
      subtitle: 'UNSTOPPABLE RUN',
    },
  },
  {
    id: 'glass-modern',
    name: 'Glass Modern',
    description: 'Frosted translucent blur dock over full-bleed gameplay with soft mint accent.',
    defaults: {
      headlineFont: 'Outfit',
      headlineWeight: 700,
      headlineSize: 58,
      textColor: '#FFFFFF',
      accentColor: '#9EE7CF',
      textAlign: 'left',
      textPosition: 'bottom',
      outline: false,
      shadow: true,
      overlayOpacity: 58,
      subtitle: '60 FPS REPLAY',
    },
  },
  {
    id: 'retro',
    name: 'Retro',
    description: 'Vintage cream card border, terracotta stamp framing and warm editorial print feel.',
    defaults: {
      headlineFont: 'Archivo Black',
      headlineWeight: 400,
      headlineSize: 58,
      textColor: '#231E18',
      accentColor: '#C85A32',
      textAlign: 'center',
      textPosition: 'bottom',
      outline: false,
      shadow: false,
      overlayOpacity: 35,
      subtitle: 'ARCHIVE VOL. 02',
    },
  },
];

export const THUMBNAIL_LEGACY_STYLES = [
  {
    id: 'clutch',
    name: 'Clutch (Classic)',
    description: 'Classic dark lower band with sharp accent vertical bar.',
    defaults: {
      headlineFont: 'Inter',
      headlineWeight: 700,
      headlineSize: 58,
      textColor: '#FFFFFF',
      accentColor: '#F0B23B',
      textAlign: 'center',
      textPosition: 'bottom',
      outline: false,
      shadow: true,
      overlayOpacity: 76,
      subtitle: '',
    },
  },
  {
    id: 'highlight',
    name: 'Highlight (Classic)',
    description: 'Classic solid top accent header banner with contrasting headline.',
    defaults: {
      headlineFont: 'Inter',
      headlineWeight: 700,
      headlineSize: 58,
      textColor: '#FFFFFF',
      accentColor: '#9E213D',
      textAlign: 'center',
      textPosition: 'top',
      outline: false,
      shadow: false,
      overlayOpacity: 85,
      subtitle: '',
    },
  },
];

export const ALL_THUMBNAIL_STYLES = [...THUMBNAIL_STYLES, ...THUMBNAIL_LEGACY_STYLES];
export const THUMBNAIL_STYLE_MAP = Object.fromEntries(ALL_THUMBNAIL_STYLES.map(s => [s.id, s]));

export function getThumbnailStyleById(id) {
  return THUMBNAIL_STYLE_MAP[id] ?? THUMBNAIL_STYLES[0];
}

export function createThumbnailState(styleOrId = 'cinematic', aspectRatio = '9:16') {
  const style = typeof styleOrId === 'string' ? getThumbnailStyleById(styleOrId) : (styleOrId ?? THUMBNAIL_STYLES[0]);
  return {
    template: style.id,
    aspectRatio: ASPECT_RATIO_MAP[aspectRatio] ? aspectRatio : '9:16',
    title: 'LATE NIGHT CLUTCH',
    subtitle: style.defaults.subtitle ?? '',
    headlineFont: style.defaults.headlineFont,
    headlineSize: style.defaults.headlineSize,
    headlineWeight: style.defaults.headlineWeight,
    textColor: style.defaults.textColor,
    accentColor: style.defaults.accentColor,
    textAlign: style.defaults.textAlign,
    textPosition: style.defaults.textPosition,
    outline: Boolean(style.defaults.outline),
    shadow: Boolean(style.defaults.shadow),
    overlayOpacity: style.defaults.overlayOpacity,
    cropX: 50,
    cropY: 50,
    useWatermark: false,
  };
}
