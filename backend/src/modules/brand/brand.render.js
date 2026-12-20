import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createTemplateState, getTemplateById } from '../../../../shared/brandTemplates.mjs';
import { ASPECT_RATIO_MAP, THUMBNAIL_STYLE_MAP, getThumbnailStyleById } from '../../../../shared/thumbnailTemplates.mjs';
import { resolveRenderFont } from './brand.fonts.js';
import { fontsDirectoryOption } from '../../utils/fonts.js';

export function safeHex(hex, fallback = '141614') {
  const clean = String(hex || '').replace(/^#/, '').trim();
  return /^[a-f\d]{6}$/i.test(clean) ? clean.toUpperCase() : fallback;
}

export function ffColor(hex, alpha = 1) {
  const clamped = Math.max(0, Math.min(1, Number(alpha ?? 1)));
  return `0x${safeHex(hex)}@${clamped.toFixed(3)}`;
}

export function contrastingHex(hex) {
  const clean = safeHex(hex);
  const channels = clean.match(/../g).map(c => {
    const srgb = Number.parseInt(c, 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  const lum = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return (lum + 0.05) / 0.05 >= 1.05 / (lum + 0.05) ? '000000' : 'FFFFFF';
}

export function sanitizeText(value) {
  return String(value ?? '').replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
}

export function wrapLines(text, maxWidthPx, fontSizePx, maxLines = 4) {
  const clean = sanitizeText(text);
  if (!clean) return '';
  const charBudget = Math.max(6, Math.floor(maxWidthPx / Math.max(8, fontSizePx * 0.56)));
  const words = clean.split(/\s+/);
  const lines = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      if (word.length <= charBudget) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += charBudget) {
          lines.push(word.slice(i, i + charBudget));
        }
      }
      continue;
    }
    if (current.length + 1 + word.length <= charBudget) {
      current += ' ' + word;
    } else {
      lines.push(current);
      current = word.length <= charBudget ? word : word.slice(0, charBudget);
    }
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    const tail = kept[maxLines - 1];
    kept[maxLines - 1] = tail.length > 3 ? tail.slice(0, Math.max(1, charBudget - 1)) + '…' : tail;
    return kept.join('\n');
  }
  return lines.join('\n');
}

function estimateTextHeight(wrapped, fontSize, lineHeight = 1.15) {
  if (!wrapped) return 0;
  const lineCount = wrapped.split('\n').length;
  const step = Math.max(fontSize, Math.round(fontSize * lineHeight));
  return fontSize + Math.max(0, lineCount - 1) * step;
}

class FilterGraphBuilder {
  constructor(width, height) {
    this.w = width;
    this.h = height;
    this.steps = [];
    this.textFiles = [];
    this.seq = 0;
  }

  pad(prefix = 'p') {
    this.seq += 1;
    return `[${prefix}${this.seq}]`;
  }

  addTextFile(text) {
    const file = `txt_${this.textFiles.length}.txt`;
    this.textFiles.push({ file, content: text });
    return file;
  }

  addAssFile(content) {
    const file = `txt_${this.textFiles.length}.ass`;
    this.textFiles.push({ file, content });
    return file;
  }

  drawBoxExpr(x, y, w, h, color, thickness = 'fill') {
    const rx = Math.max(0, Math.round(x));
    const ry = Math.max(0, Math.round(y));
    const rw = Math.max(1, Math.round(w));
    const rh = Math.max(1, Math.round(h));
    const t = thickness === 'fill' ? 'fill' : String(Math.max(1, Math.round(thickness)));
    return `drawbox=x=${rx}:y=${ry}:w=${rw}:h=${rh}:color=${color}:t=${t}`;
  }

  drawTextExpr({
    text,
    fontOption,
    assFamily = 'Arial',
    weight = 700,
    fontSize,
    colorHex,
    alpha = 1,
    boxX,
    boxW,
    y,
    align = 'left',
    lineHeight = 1.12,
    letterSpacing = 0,
    outline = false,
    shadow = false,
    padX = 0,
  }) {
    const wrapped = text;
    if (!wrapped) return null;
    const size = Math.max(12, Math.round(fontSize));
    const safeBx = Math.round(boxX);
    const safeBw = Math.max(40, Math.round(boxW));
    const safePad = Math.round(padX);
    const rawSpacingPx = Number.isFinite(letterSpacing) ? letterSpacing * size : 0;

    if (Math.abs(rawSpacingPx) >= 0.5) {
      const clampedSpacing = Math.max(-size * 0.15, Math.min(size * 0.5, rawSpacingPx));
      const cleanHex = safeHex(colorHex, 'FFFFFF');
      const bgr = cleanHex.match(/../g).reverse().join('');
      const invAlpha = Math.round((1 - Math.max(0, Math.min(1, alpha))) * 255).toString(16).padStart(2, '0').toUpperCase();
      const primary = `&H${invAlpha}${bgr}`;
      const assAlign = align === 'center' ? 8 : align === 'right' ? 9 : 7;
      const marginL = Math.max(0, safeBx + safePad);
      const marginR = Math.max(0, this.w - (safeBx + safeBw - safePad));
      const marginV = Math.max(0, Math.round(y));
      const safeDialogue = wrapped
        .replace(/[\p{Cc}\u2028\u2029]/gu, ch => (ch === '\n' ? '\n' : ' '))
        .replaceAll('\\', '＼')
        .replaceAll('{', '｛')
        .replaceAll('}', '｝')
        .split('\n')
        .join('\\N');
      const assContent = [
        '[Script Info]',
        'ScriptType: v4.00+',
        'WrapStyle: 0',
        'ScaledBorderAndShadow: yes',
        `PlayResX: ${this.w}`,
        `PlayResY: ${this.h}`,
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        `Style: Default,${assFamily},${Math.round(size * 1.12)},${primary},${primary},&H26000000,&H52000000,${weight >= 600 ? -1 : 0},0,0,0,100,100,${clampedSpacing.toFixed(1)},0,1,${outline ? 3 : 0},${shadow ? 3 : 0},${assAlign},${marginL},${marginR},${marginV},1`,
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        `Dialogue: 0,0:00:00.00,10:00:00.00,Default,,0,0,0,,${safeDialogue}`,
        '',
      ].join('\n');
      const assFile = this.addAssFile(assContent);
      return `ass=filename=${assFile}:${fontsDirectoryOption()}`;
    }

    const file = this.addTextFile(wrapped);
    const spacing = Math.max(0, Math.round(size * (lineHeight - 1)));
    let xExpr = `${safeBx + safePad}`;
    if (align === 'center') xExpr = `${safeBx}+(${safeBw}-text_w)/2`;
    else if (align === 'right') xExpr = `${safeBx + safeBw - safePad}-text_w`;
    const parts = [
      `drawtext=${fontOption}`,
      `textfile=${file}`,
      'expansion=none',
      'fix_bounds=1',
      `fontcolor=${ffColor(colorHex, alpha)}`,
      `fontsize=${size}`,
      `line_spacing=${spacing}`,
      `x=${xExpr}`,
      `y=${Math.round(y)}`,
    ];
    if (outline) {
      parts.push('borderw=3', 'bordercolor=0x000000@0.85');
    }
    if (shadow) {
      parts.push('shadowx=2', 'shadowy=4', 'shadowcolor=0x000000@0.68');
    }
    return parts.join(':');
  }

  gradientScrimFilters(yStart, yEnd, colorHex, maxAlpha, bands = 10) {
    const filters = [];
    const span = Math.max(10, yEnd - yStart);
    const step = span / bands;
    for (let i = 0; i < bands; i += 1) {
      const t = (i + 1) / bands;
      const alpha = maxAlpha * (t ** 1.35);
      filters.push(
        this.drawBoxExpr(0, yStart + i * step, this.w, Math.ceil(step) + 1, ffColor(colorHex, alpha)),
      );
    }
    return filters;
  }

  applyChain(inPad, filters) {
    const active = filters.filter(Boolean);
    if (!active.length) return inPad;
    const out = this.pad('f');
    this.steps.push(`${inPad}${active.join(',')}${out}`);
    return out;
  }

  overlayMedia(basePad, srcPad, { x, y, w, h, rotateRad = 0, borderColor = null, borderWidth = 0, dimColor = null }) {
    const rw = Math.max(16, Math.round(w));
    const rh = Math.max(16, Math.round(h));
    const mw = rw % 2 === 0 ? rw : rw - 1;
    const mh = rh % 2 === 0 ? rh : rh - 1;
    const mediaOut = this.pad('m');
    const ops = [
      `scale=${mw}:${mh}:force_original_aspect_ratio=increase`,
      `crop=${mw}:${mh}`,
      'setsar=1',
    ];
    if (dimColor) ops.push(this.drawBoxExpr(0, 0, mw, mh, dimColor));
    if (borderWidth > 0 && borderColor) ops.push(this.drawBoxExpr(0, 0, mw, mh, borderColor, borderWidth));
    if (rotateRad) {
      ops.push('format=rgba', `rotate=${rotateRad.toFixed(5)}:ow=rotw(${rotateRad.toFixed(5)}):oh=roth(${rotateRad.toFixed(5)}):c=0x00000000`);
    }
    this.steps.push(`${srcPad}${ops.join(',')}${mediaOut}`);
    const out = this.pad('o');
    this.steps.push(`${basePad}${mediaOut}overlay=x=${Math.round(x)}:y=${Math.round(y)}${rotateRad ? ':format=auto' : ''}${out}`);
    return out;
  }

  frostedPanel(basePad, { x, y, w, h, bgHex, bgAlpha, borderAlpha = 0.24 }) {
    const rx = Math.max(0, Math.min(this.w - 16, Math.round(x)));
    const ry = Math.max(0, Math.min(this.h - 16, Math.round(y)));
    const rw = Math.max(16, Math.min(this.w - rx, Math.round(w)));
    const rh = Math.max(16, Math.min(this.h - ry, Math.round(h)));
    const s1 = this.pad('gs');
    const s2 = this.pad('gs');
    const panel = this.pad('gp');
    const out = this.pad('go');
    this.steps.push(`${basePad}split${s1}${s2}`);
    this.steps.push(
      `${s2}crop=${rw}:${rh}:${rx}:${ry},gblur=sigma=18,` +
      `${this.drawBoxExpr(0, 0, rw, rh, ffColor(bgHex, bgAlpha))},` +
      `${this.drawBoxExpr(0, 0, rw, rh, ffColor('FFFFFF', borderAlpha), 2)}${panel}`,
    );
    this.steps.push(`${s1}${panel}overlay=x=${rx}:y=${ry}${out}`);
    return out;
  }

  solidCanvasFromSource(srcPad, bgHex) {
    const bgSrc = this.pad('bg');
    const mediaSrc = this.pad('ms');
    const canvas = this.pad('cv');
    this.steps.push(`${srcPad}split${bgSrc}${mediaSrc}`);
    this.steps.push(
      `${bgSrc}scale=${this.w}:${this.h}:force_original_aspect_ratio=increase,crop=${this.w}:${this.h},setsar=1,` +
      `${this.drawBoxExpr(0, 0, this.w, this.h, ffColor(bgHex, 1))}${canvas}`,
    );
    return { canvas, mediaSrc };
  }
}

async function renderStack(builder, items, { boxX, boxW, startY, align, padX = 0, gap = 14 }) {
  const filters = [];
  let cursorY = startY;
  for (const item of items) {
    if (!item) continue;
    if (item.kind === 'rule') {
      const rw = Math.round(item.width ?? boxW * 0.22);
      let rx = Math.round(boxX + padX);
      if (align === 'center') rx = Math.round(boxX + (boxW - rw) / 2);
      else if (align === 'right') rx = Math.round(boxX + boxW - padX - rw);
      filters.push(builder.drawBoxExpr(rx, cursorY, rw, Math.max(4, Math.round(item.height ?? 6)), ffColor(item.colorHex, item.alpha ?? 1)));
      cursorY += Math.max(4, Math.round(item.height ?? 6)) + gap;
      continue;
    }
    const letterSpacing = Number(item.letterSpacing ?? 0);
    const trackingFactor = letterSpacing > 0 ? Math.max(1, 1 + letterSpacing * 1.4) : 1;
    const wrapped = wrapLines(item.text, Math.max(80, (boxW - padX * 2) / trackingFactor), item.fontSize, item.maxLines ?? 4);
    if (!wrapped) continue;
    const resolved = await resolveRenderFont(item.fontId, item.weight);
    const expr = builder.drawTextExpr({
      text: wrapped,
      fontOption: resolved.option,
      assFamily: resolved.assFamily,
      weight: item.weight ?? 700,
      fontSize: item.fontSize,
      colorHex: item.colorHex,
      alpha: item.alpha ?? 1,
      boxX,
      boxW,
      y: cursorY,
      align,
      lineHeight: item.lineHeight ?? 1.12,
      letterSpacing,
      outline: item.outline,
      shadow: item.shadow,
      padX,
    });
    if (expr) {
      filters.push(expr);
      cursorY += estimateTextHeight(wrapped, item.fontSize, item.lineHeight ?? 1.12) + gap;
    }
  }
  return { filters, endY: cursorY };
}

function normalizeBrandTemplate(snapshot) {
  const tplInput = snapshot?.template ?? snapshot;
  const template = getTemplateById(tplInput?.templateId);
  const defaults = createTemplateState(template);
  return {
    template,
    content: { ...defaults.content, ...(tplInput?.content ?? {}) },
    typography: { ...defaults.typography, ...(tplInput?.typography ?? {}) },
    colors: { ...defaults.colors, ...(tplInput?.colors ?? {}) },
    visibility: { ...defaults.visibility, ...(tplInput?.visibility ?? {}) },
    splitRatio: tplInput?.splitRatio ?? defaults.splitRatio,
  };
}

/**
 * Compile any of the 15 Brand Templates into a safe FFmpeg filtergraph.
 */
export async function buildBrandTemplateVideoFilter({
  srcPad = '[src]',
  width = 1080,
  height = 1920,
  snapshot,
}) {
  const { template, content, typography, colors, visibility, splitRatio } = normalizeBrandTemplate(snapshot);
  const variant = template.layout.variant;
  const b = new FilterGraphBuilder(width, height);
  const unit = Math.min(width, height) / 100; // 1 cqw in CSS == 10.8 px at 1080w
  const headPx = Math.round((typography.headlineSize ?? 24) * 0.42 * unit);
  const bodyFont = typography.bodyFont || 'Inter';
  const headFont = typography.headlineFont || 'Inter';
  const headWeight = typography.headlineWeight ?? 700;
  const align = typography.textAlign || 'left';
  const textHex = safeHex(colors.text, 'F5F2EB');
  const accentHex = safeHex(colors.accent, 'E2C48C');
  const bgHex = safeHex(colors.background, '171513');
  const frameBgHex = safeHex(colors.frameBg || colors.background, bgHex);
  const bgAlpha = Math.max(0, Math.min(1, Number(colors.bgOpacity ?? 96) / 100));
  const outline = Boolean(typography.outline);
  const shadow = Boolean(typography.shadow);
  const lh = Number(typography.lineHeight ?? 1.08);
  const letterSpacing = Number(typography.letterSpacing ?? 0);
  const vis = (field) => visibility[field] !== false && Boolean(sanitizeText(content[field]));

  const badgeItem = (colorHex = accentHex) => vis('badge') && {
    text: sanitizeText(content.badge).toUpperCase(),
    fontId: bodyFont, weight: 700, fontSize: Math.round(3.6 * unit), colorHex, maxLines: 1,
  };
  const categoryItem = (colorHex = accentHex) => vis('category') && {
    text: sanitizeText(content.category).toUpperCase(),
    fontId: bodyFont, weight: 700, fontSize: Math.round(3.9 * unit), colorHex, maxLines: 1,
  };
  const ruleItem = () => visibility.accentRule !== false && { kind: 'rule', colorHex: accentHex, width: Math.round(18 * unit), height: Math.round(0.65 * unit) };
  const headlineItem = (colorHex = textHex) => vis('headline') && {
    text: content.headline, fontId: headFont, weight: headWeight, fontSize: headPx,
    colorHex, lineHeight: lh, letterSpacing, outline, shadow, maxLines: 4,
  };
  const subtitleItem = (colorHex = textHex) => vis('subtitle') && {
    text: content.subtitle, fontId: bodyFont, weight: 600, fontSize: Math.round(4.5 * unit),
    colorHex, alpha: 0.88, lineHeight: 1.25, outline, shadow, maxLines: 3,
  };
  const captionItem = (colorHex = textHex) => vis('caption') && {
    text: content.caption, fontId: bodyFont, weight: 500, fontSize: Math.round(4.3 * unit),
    colorHex, alpha: 0.9, lineHeight: 1.32, outline, shadow, maxLines: 4,
  };
  const handleItem = (colorHex = textHex) => vis('handle') && {
    text: content.handle, fontId: bodyFont, weight: 600, fontSize: Math.round(3.7 * unit), colorHex, alpha: 0.78, maxLines: 1,
  };
  const creatorItem = (colorHex = textHex) => vis('creatorName') && {
    text: content.creatorName, fontId: bodyFont, weight: 700, fontSize: Math.round(4.1 * unit), colorHex, maxLines: 1,
  };

  let cur;
  const fullBleed = () => {
    const out = b.pad('fb');
    b.steps.push(`${srcPad}scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1${out}`);
    return out;
  };

  const margin = Math.round(6 * unit);
  const innerW = width - margin * 2;
  const posBaseY = typography.textPosition === 'top' ? Math.round(height * 0.08)
    : typography.textPosition === 'center' ? Math.round(height * 0.38) : Math.round(height * 0.64);

  switch (variant) {
    case 'editorial-cover': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, frameBgHex);
      cur = b.overlayMedia(canvas, mediaSrc, {
        x: Math.round(width * 0.18), y: Math.round(height * 0.28),
        w: Math.round(width * 0.77), h: Math.round(height * 0.58),
      });
      const top = await renderStack(b, [badgeItem(), ruleItem(), headlineItem(), subtitleItem()], {
        boxX: margin, boxW: innerW, startY: Math.round(height * 0.065), align, gap: Math.round(2 * unit),
      });
      const footY = Math.round(height * 0.895);
      const footLine = b.drawBoxExpr(margin, footY, innerW, 2, ffColor(textHex, 0.75));
      const footLeft = await renderStack(b, [categoryItem()], { boxX: margin, boxW: innerW / 2, startY: footY + Math.round(2.4 * unit), align: 'left', gap: 0 });
      const footRight = await renderStack(b, [creatorItem()], { boxX: margin + innerW / 2, boxW: innerW / 2, startY: footY + Math.round(2.4 * unit), align: 'right', gap: 0 });
      cur = b.applyChain(cur, [...top.filters, footLine, ...footLeft.filters, ...footRight.filters]);
      break;
    }
    case 'social-card': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, frameBgHex);
      const cardX = margin;
      const cardW = innerW;
      const cardY = Math.round(height * 0.16);
      const cardH = Math.round(height * 0.68);
      const mediaH = Math.round(cardW * 0.74);
      const mediaY = cardY + Math.round(13 * unit);
      cur = b.applyChain(canvas, [
        b.drawBoxExpr(cardX, cardY, cardW, cardH, ffColor(bgHex, bgAlpha)),
        b.drawBoxExpr(cardX, cardY, cardW, cardH, ffColor(textHex, 0.18), 2),
      ]);
      cur = b.overlayMedia(cur, mediaSrc, { x: cardX, y: mediaY, w: cardW, h: mediaH });
      const head = await renderStack(b, [creatorItem(), handleItem()], {
        boxX: cardX + Math.round(4 * unit), boxW: cardW - Math.round(8 * unit), startY: cardY + Math.round(3 * unit), align: 'left', gap: Math.round(0.8 * unit),
      });
      const foot = await renderStack(b, [categoryItem(), headlineItem(), captionItem()], {
        boxX: cardX + Math.round(4 * unit), boxW: cardW - Math.round(8 * unit), startY: mediaY + mediaH + Math.round(3 * unit), align, gap: Math.round(1.6 * unit),
      });
      cur = b.applyChain(cur, [...head.filters, ...foot.filters]);
      break;
    }
    case 'letterbox': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, frameBgHex);
      cur = b.overlayMedia(canvas, mediaSrc, {
        x: 0, y: Math.round(height * 0.17), w: width, h: Math.round(height * 0.66), dimColor: ffColor('000000', 0.22),
      });
      const topL = await renderStack(b, [badgeItem()], { boxX: margin, boxW: innerW / 2, startY: Math.round(height * 0.06), align: 'left', gap: 0 });
      const topR = await renderStack(b, [creatorItem()], { boxX: margin + innerW / 2, boxW: innerW / 2, startY: Math.round(height * 0.06), align: 'right', gap: 0 });
      const bot = await renderStack(b, [ruleItem(), headlineItem(), subtitleItem()], {
        boxX: margin, boxW: innerW, startY: Math.round(height * 0.72), align, gap: Math.round(1.8 * unit),
      });
      cur = b.applyChain(cur, [...topL.filters, ...topR.filters, ...bot.filters]);
      break;
    }
    case 'swiss-grid': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, frameBgHex);
      const top = await renderStack(b, [badgeItem(), headlineItem(), subtitleItem()], {
        boxX: margin, boxW: innerW, startY: Math.round(height * 0.06), align, gap: Math.round(2 * unit),
      });
      const lineY = Math.max(Math.round(height * 0.28), top.endY + Math.round(1.5 * unit));
      const mediaY = lineY + Math.round(3.2 * unit);
      const footY = Math.round(height * 0.89);
      const mediaH = Math.max(240, footY - Math.round(3.2 * unit) - mediaY);
      cur = b.overlayMedia(canvas, mediaSrc, { x: margin, y: mediaY, w: innerW, h: mediaH });
      const footL = await renderStack(b, [categoryItem()], { boxX: margin, boxW: innerW * 0.7, startY: footY + Math.round(2 * unit), align: 'left', gap: 0 });
      const footR = await renderStack(b, [ruleItem()], { boxX: margin + innerW * 0.7, boxW: innerW * 0.3, startY: footY + Math.round(3 * unit), align: 'right', gap: 0 });
      cur = b.applyChain(cur, [
        ...top.filters,
        b.drawBoxExpr(margin, lineY, innerW, 3, ffColor(textHex, 1)),
        b.drawBoxExpr(margin, footY, innerW, 2, ffColor(textHex, 1)),
        ...footL.filters,
        ...footR.filters,
      ]);
      break;
    }
    case 'glass-float': {
      cur = fullBleed();
      if (vis('category')) {
        const pillW = Math.round(width * 0.44);
        const pillH = Math.round(8.5 * unit);
        cur = b.frostedPanel(cur, { x: margin, y: Math.round(height * 0.06), w: pillW, h: pillH, bgHex, bgAlpha: Math.max(0.28, bgAlpha) });
        const pillTxt = await renderStack(b, [categoryItem()], { boxX: margin + Math.round(3 * unit), boxW: pillW - Math.round(6 * unit), startY: Math.round(height * 0.06 + 2.3 * unit), align: 'left', gap: 0 });
        cur = b.applyChain(cur, pillTxt.filters);
      }
      const cardY = typography.textPosition === 'top' ? Math.round(height * 0.16)
        : typography.textPosition === 'center' ? Math.round(height * 0.40) : Math.round(height * 0.65);
      const cardH = Math.round(height * 0.27);
      cur = b.frostedPanel(cur, { x: margin, y: cardY, w: innerW, h: cardH, bgHex, bgAlpha: Math.max(0.32, bgAlpha) });
      const cardTxt = await renderStack(b, [headlineItem(), subtitleItem(), handleItem(accentHex)], {
        boxX: margin + Math.round(4 * unit), boxW: innerW - Math.round(8 * unit), startY: cardY + Math.round(4 * unit), align, gap: Math.round(1.8 * unit),
      });
      cur = b.applyChain(cur, cardTxt.filters);
      break;
    }
    case 'bold-poster': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, frameBgHex);
      const top = await renderStack(b, [badgeItem(), headlineItem()], {
        boxX: margin, boxW: innerW, startY: Math.round(height * 0.055), align, gap: Math.round(1.6 * unit),
      });
      const mediaY = Math.max(Math.round(height * 0.24), top.endY + Math.round(2 * unit));
      const stripY = Math.round(height * 0.855);
      const stripH = Math.round(10 * unit);
      cur = b.overlayMedia(canvas, mediaSrc, { x: margin, y: mediaY, w: innerW, h: Math.max(240, stripY - Math.round(3 * unit) - mediaY) });
      const stripBar = b.drawBoxExpr(margin, stripY, innerW, stripH, ffColor(accentHex, 1));
      const stripDark = '111210';
      const sL = await renderStack(b, [subtitleItem(stripDark)], { boxX: margin + Math.round(3 * unit), boxW: innerW * 0.6, startY: stripY + Math.round(2.5 * unit), align: 'left', gap: 0 });
      const sR = await renderStack(b, [creatorItem(stripDark)], { boxX: margin + innerW * 0.6, boxW: innerW * 0.4 - Math.round(3 * unit), startY: stripY + Math.round(2.8 * unit), align: 'right', gap: 0 });
      cur = b.applyChain(cur, [...top.filters, stripBar, ...sL.filters, ...sR.filters]);
      break;
    }
    case 'collage-layered': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, frameBgHex);
      const plate = b.drawBoxExpr(Math.round(width * 0.08), Math.round(height * 0.14), Math.round(width * 0.78), Math.round(height * 0.54), ffColor(accentHex, 1));
      cur = b.applyChain(canvas, [plate]);
      cur = b.overlayMedia(cur, mediaSrc, {
        x: Math.round(width * 0.13), y: Math.round(height * 0.18),
        w: Math.round(width * 0.78), h: Math.round(height * 0.46),
        rotateRad: -0.02618,
      });
      const topL = await renderStack(b, [badgeItem()], { boxX: margin, boxW: innerW / 2, startY: Math.round(height * 0.055), align: 'left', gap: 0 });
      const topR = await renderStack(b, [categoryItem()], { boxX: margin + innerW / 2, boxW: innerW / 2, startY: Math.round(height * 0.055), align: 'right', gap: 0 });
      const bot = await renderStack(b, [ruleItem(), headlineItem(), captionItem(), handleItem()], {
        boxX: margin, boxW: innerW, startY: Math.round(height * 0.69), align, gap: Math.round(1.6 * unit),
      });
      cur = b.applyChain(cur, [...topL.filters, ...topR.filters, ...bot.filters]);
      break;
    }
    case 'luxury-frame': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, frameBgHex);
      const inset = Math.round(5 * unit);
      const frameW = width - inset * 2;
      const frameH = height - inset * 2;
      cur = b.applyChain(canvas, [b.drawBoxExpr(inset, inset, frameW, frameH, ffColor(accentHex, 0.9), 3)]);
      cur = b.overlayMedia(cur, mediaSrc, {
        x: inset + Math.round(4 * unit), y: Math.round(height * 0.14),
        w: frameW - Math.round(8 * unit), h: Math.round(height * 0.56),
        borderColor: ffColor('FFFFFF', 0.25), borderWidth: 2,
      });
      const topL = await renderStack(b, [badgeItem()], { boxX: inset + Math.round(4 * unit), boxW: frameW / 2, startY: inset + Math.round(3.5 * unit), align: 'left', gap: 0 });
      const topR = await renderStack(b, [creatorItem()], { boxX: inset + frameW / 2, boxW: frameW / 2 - Math.round(4 * unit), startY: inset + Math.round(3.5 * unit), align: 'right', gap: 0 });
      const bot = await renderStack(b, [headlineItem(), subtitleItem()], {
        boxX: inset + Math.round(4 * unit), boxW: frameW - Math.round(8 * unit), startY: Math.round(height * 0.74), align, gap: Math.round(1.8 * unit),
      });
      cur = b.applyChain(cur, [...topL.filters, ...topR.filters, ...bot.filters]);
      break;
    }
    case 'creator-post': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, bgHex);
      const topY = Math.round(height * 0.14);
      const head = await renderStack(b, [creatorItem(), handleItem()], {
        boxX: margin, boxW: innerW, startY: topY, align: 'left', gap: Math.round(0.8 * unit),
      });
      const bodyTxt = await renderStack(b, [captionItem(), categoryItem()], {
        boxX: margin, boxW: innerW, startY: Math.max(topY + Math.round(10 * unit), head.endY + Math.round(2 * unit)), align, gap: Math.round(1.4 * unit),
      });
      const mediaY = Math.max(Math.round(height * 0.36), bodyTxt.endY + Math.round(2.5 * unit));
      cur = b.overlayMedia(canvas, mediaSrc, { x: margin, y: mediaY, w: innerW, h: Math.round(innerW * 0.625) });
      cur = b.applyChain(cur, [...head.filters, ...bodyTxt.filters]);
      break;
    }
    case 'kinetic-stagger': {
      cur = fullBleed();
      cur = b.applyChain(cur, [b.drawBoxExpr(0, 0, width, height, ffColor(bgHex, bgAlpha))]);
      const top = await renderStack(b, [categoryItem()], { boxX: margin, boxW: innerW, startY: Math.round(height * 0.08), align: 'left', gap: 0 });
      const center = await renderStack(b, [headlineItem()], {
        boxX: margin, boxW: innerW, startY: Math.round(height * 0.40), align, gap: Math.round(2 * unit),
      });
      const subFilters = [];
      if (vis('subtitle')) {
        const pillY = center.endY + Math.round(1.5 * unit);
        const pillH = Math.round(9 * unit);
        subFilters.push(b.drawBoxExpr(margin, pillY, Math.round(innerW * 0.85), pillH, ffColor(accentHex, 1)));
        const sub = await renderStack(b, [{
          text: content.subtitle, fontId: bodyFont, weight: 700, fontSize: Math.round(4.4 * unit),
          colorHex: '121211', maxLines: 1,
        }], { boxX: margin + Math.round(3 * unit), boxW: Math.round(innerW * 0.8), startY: pillY + Math.round(2 * unit), align: 'left', gap: 0 });
        subFilters.push(...sub.filters);
      }
      const bot = await renderStack(b, [ruleItem(), badgeItem(textHex)], {
        boxX: margin, boxW: innerW, startY: Math.round(height * 0.84), align: 'left', gap: Math.round(1.8 * unit),
      });
      cur = b.applyChain(cur, [...top.filters, ...center.filters, ...subFilters, ...bot.filters]);
      break;
    }
    case 'retro-badge': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, frameBgHex);
      const inset = Math.round(5.5 * unit);
      const boxW = width - inset * 2;
      const boxH = height - inset * 2;
      const pad = Math.round(4.5 * unit);
      cur = b.applyChain(canvas, [b.drawBoxExpr(inset, inset, boxW, boxH, ffColor(textHex, 1), 4)]);
      const top = await renderStack(b, [badgeItem(), headlineItem()], {
        boxX: inset + pad, boxW: boxW - pad * 2, startY: inset + pad, align, gap: Math.round(1.6 * unit),
      });
      const mediaY = Math.max(Math.round(height * 0.25), top.endY + Math.round(2 * unit));
      const footY = Math.round(height * 0.83);
      cur = b.overlayMedia(cur, mediaSrc, {
        x: inset + pad, y: mediaY, w: boxW - pad * 2, h: Math.max(240, footY - Math.round(3 * unit) - mediaY),
        borderColor: ffColor(textHex, 1), borderWidth: 4,
      });
      const sub = await renderStack(b, [subtitleItem()], {
        boxX: inset + pad, boxW: (boxW - pad * 2) * 0.56, startY: footY + Math.round(1.5 * unit), align: 'left', gap: 0,
      });
      const stampFilters = [];
      if (vis('creatorName')) {
        const sw = Math.round((boxW - pad * 2) * 0.4);
        const sx = inset + boxW - pad - sw;
        stampFilters.push(b.drawBoxExpr(sx, footY + Math.round(1 * unit), sw, Math.round(7.5 * unit), ffColor(accentHex, 1)));
        const stamp = await renderStack(b, [creatorItem('FFFFFF')], {
          boxX: sx, boxW: sw, startY: footY + Math.round(2.8 * unit), align: 'center', gap: 0,
        });
        stampFilters.push(...stamp.filters);
      }
      cur = b.applyChain(cur, [...top.filters, ...sub.filters, ...stampFilters]);
      break;
    }
    case 'spotlight-bleed': {
      cur = fullBleed();
      const scrim = b.gradientScrimFilters(Math.round(height * 0.32), height, bgHex, bgAlpha, 12);
      const bot = await renderStack(b, [categoryItem(), ruleItem(), headlineItem(), subtitleItem()], {
        boxX: margin, boxW: innerW, startY: typography.textPosition === 'top' ? Math.round(height * 0.1) : Math.round(height * 0.65), align, gap: Math.round(2 * unit),
      });
      cur = b.applyChain(cur, [...scrim, ...bot.filters]);
      break;
    }
    case 'split-dual': {
      const ratio = Math.max(35, Math.min(72, Number(splitRatio ?? 56))) / 100;
      const splitY = Math.round(height * ratio);
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, bgHex);
      cur = b.overlayMedia(canvas, mediaSrc, { x: 0, y: 0, w: width, h: splitY });
      const bodyTop = splitY + Math.round(5.5 * unit);
      const body = await renderStack(b, [categoryItem(), headlineItem(), subtitleItem()], {
        boxX: margin, boxW: innerW, startY: bodyTop, align, gap: Math.round(2 * unit),
      });
      const foot = await renderStack(b, [ruleItem(), handleItem()], {
        boxX: margin, boxW: innerW, startY: Math.round(height * 0.90), align: 'left', gap: Math.round(1.5 * unit),
      });
      cur = b.applyChain(cur, [...body.filters, ...foot.filters]);
      break;
    }
    case 'studio-strip': {
      const { canvas, mediaSrc } = b.solidCanvasFromSource(srcPad, frameBgHex);
      const topY = Math.round(height * 0.06);
      const topL = await renderStack(b, [creatorItem()], { boxX: margin, boxW: innerW * 0.55, startY: topY + Math.round(1.2 * unit), align: 'left', gap: 0 });
      const pillFilters = [];
      if (vis('category')) {
        const pw = Math.round(innerW * 0.42);
        const px = width - margin - pw;
        pillFilters.push(b.drawBoxExpr(px, topY, pw, Math.round(7.5 * unit), ffColor(accentHex, 1)));
        const pt = await renderStack(b, [categoryItem('141614')], { boxX: px, boxW: pw, startY: topY + Math.round(1.8 * unit), align: 'center', gap: 0 });
        pillFilters.push(...pt.filters);
      }
      const mediaY = Math.round(height * 0.14);
      const botY = Math.round(height * 0.72);
      cur = b.overlayMedia(canvas, mediaSrc, {
        x: margin, y: mediaY, w: innerW, h: Math.max(240, botY - Math.round(3 * unit) - mediaY),
        borderColor: ffColor('FFFFFF', 0.16), borderWidth: 2,
      });
      const bot = await renderStack(b, [ruleItem(), headlineItem(), captionItem()], {
        boxX: margin, boxW: innerW, startY: botY, align, gap: Math.round(1.8 * unit),
      });
      cur = b.applyChain(cur, [...topL.filters, ...pillFilters, ...bot.filters]);
      break;
    }
    case 'signature-script':
    default: {
      cur = fullBleed();
      const topScrim = b.drawBoxExpr(0, 0, width, Math.round(height * 0.25), ffColor('000000', 0.22));
      const botScrim = b.gradientScrimFilters(Math.round(height * 0.35), height, bgHex, bgAlpha, 12);
      const top = await renderStack(b, [badgeItem()], { boxX: margin, boxW: innerW, startY: Math.round(height * 0.06), align, gap: 0 });
      const bot = await renderStack(b, [headlineItem(), subtitleItem(), creatorItem(accentHex)], {
        boxX: margin, boxW: innerW, startY: posBaseY, align, gap: Math.round(2 * unit),
      });
      cur = b.applyChain(cur, [topScrim, ...botScrim, ...top.filters, ...bot.filters]);
      break;
    }
  }

  return { steps: b.steps, outputPad: cur, textFiles: b.textFiles };
}

/**
 * Legacy thumbnail filtergraph builder (preserved strictly for 1280x720 clutch/highlight/versus callers).
 */
export async function buildLegacyThumbnailGraph(template, colors, headline, workDir) {
  const font = await resolveRenderFont('Inter', 700);
  const [accent, secondary] = colors.map(c => '0x' + safeHex(c));
  const box = (x, y, w, h, c) => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${c}:t=fill`;
  const maxLen = Math.max(1, ...headline.split('\n').map(l => [...l].length));
  const size = Math.min(48, Math.floor(1100 / maxLen));
  await writeFile(path.join(workDir, 'title.txt'), headline, { flag: 'wx' });
  const textDraw = (y, color) =>
    `drawtext=${font.option}:textfile=title.txt:expansion=none:fix_bounds=1:fontcolor=${color}:fontsize=${size}:line_spacing=8:x=(w-text_w)/2:y=${y}`;
  const layers = (() => {
    switch (template) {
      case 'clutch':
        return [box(0, 480, 1280, 240, 'black@0.76'), box(48, 525, 10, 143, accent), textDraw(536, 'white')];
      case 'highlight':
        return [box(0, 0, 1280, 176, accent), textDraw(30, contrastingHex(colors[0]) === '000000' ? 'black' : 'white')];
      case 'versus':
        return [
          box(0, 0, 125, 720, accent + '@0.85'),
          box(1155, 0, 125, 720, secondary + '@0.85'),
          box(0, 526, 1280, 194, 'black@0.76'),
          `drawtext=${font.option}:text=VS:fontcolor=white:borderw=4:fontsize=84:x=(w-text_w)/2:y=290`,
          textDraw(565, 'white'),
        ];
      default:
        throw new Error('Unknown legacy thumbnail template');
    }
  })();
  return ['scale=1280:720:force_original_aspect_ratio=increase', 'crop=1280:720', 'setsar=1', ...layers].join(',');
}

/**
 * Upgraded 8-style + multi-aspect-ratio Thumbnail FFmpeg compositor.
 */
export async function buildThumbnailGraph({
  width,
  height,
  options,
  colors,
  watermark,
}) {
  const style = getThumbnailStyleById(options.template);
  const d = style.defaults;
  const b = new FilterGraphBuilder(width, height);
  const shortEdge = Math.min(width, height);
  const unit = shortEdge / 100; // ~10.8px at 1080, ~7.2px at 720

  const cropX = Math.max(0, Math.min(100, Number(options.cropX ?? 50)));
  const cropY = Math.max(0, Math.min(100, Number(options.cropY ?? 50)));
  const scaleCrop = [
    `scale=${width}:${height}:force_original_aspect_ratio=increase`,
    `crop=${width}:${height}:'(iw-ow)*${(cropX / 100).toFixed(3)}':'(ih-oh)*${(cropY / 100).toFixed(3)}'`,
    'setsar=1',
  ];

  const basePad = b.pad('base');
  b.steps.push(`[0:v]${scaleCrop.join(',')}${basePad}`);

  const fontId = options.headlineFont || d.headlineFont;
  const weight = options.headlineWeight ?? d.headlineWeight;
  const sizeScale = shortEdge / 1080;
  const fontSize = Math.round((options.headlineSize ?? d.headlineSize) * sizeScale);
  const textHex = safeHex(options.textColor ?? d.textColor, 'FFFFFF');
  const accentHex = safeHex(options.accentColor ?? colors[0] ?? d.accentColor, 'F0B23B');
  const secondaryHex = safeHex(colors[1] ?? d.secondaryColor ?? '942A46', '942A46');
  const align = options.textAlign || d.textAlign || 'center';
  const pos = options.textPosition || d.textPosition || 'bottom';
  const outline = options.outline ?? Boolean(d.outline);
  const shadow = options.shadow ?? Boolean(d.shadow);
  const overlayAlpha = Math.max(0, Math.min(1, Number(options.overlayOpacity ?? d.overlayOpacity) / 100));
  const titleText = sanitizeText(options.title);
  const subtitleText = sanitizeText(options.subtitle ?? '');

  const margin = Math.round(width * 0.06);
  const innerW = width - margin * 2;
  const yForPos = (topRatio = 0.08, centerRatio = 0.40, bottomRatio = 0.72) =>
    Math.round(height * (pos === 'top' ? topRatio : pos === 'center' ? centerRatio : bottomRatio));

  const titleItem = (colorHex = textHex, maxLines = 3) => ({
    text: titleText, fontId, weight, fontSize, colorHex, outline, shadow, lineHeight: 1.06, maxLines,
  });
  const subItem = (colorHex = accentHex) => subtitleText && ({
    text: subtitleText, fontId: 'Inter', weight: 700, fontSize: Math.round(3.6 * unit), colorHex, outline: false, shadow, maxLines: 2,
  });

  let cur = basePad;
  switch (style.id) {
    case 'cinematic': {
      cur = b.applyChain(cur, [
        'vignette=angle=PI/5',
        ...b.gradientScrimFilters(Math.round(height * 0.35), height, '090A0C', Math.max(0.45, overlayAlpha), 12),
      ]);
      const stack = await renderStack(b, [
        { kind: 'rule', colorHex: accentHex, width: Math.round(width * 0.16), height: Math.max(5, Math.round(0.6 * unit)) },
        titleItem(textHex),
        subItem(accentHex),
      ], { boxX: margin, boxW: innerW, startY: yForPos(0.08, 0.40, 0.70), align, gap: Math.round(2 * unit) });
      cur = b.applyChain(cur, stack.filters);
      break;
    }
    case 'gaming-hype': {
      const railW = Math.max(12, Math.round(width * 0.02));
      cur = b.applyChain(cur, [
        ...b.gradientScrimFilters(pos === 'top' ? 0 : Math.round(height * 0.40), pos === 'top' ? Math.round(height * 0.48) : height, '0B0E17', Math.max(0.4, overlayAlpha), 10),
        b.drawBoxExpr(0, 0, railW, height, ffColor(accentHex, 0.95)),
        b.drawBoxExpr(width - railW, 0, railW, height, ffColor(accentHex, 0.95)),
      ]);
      const pillY = yForPos(0.07, 0.36, 0.66);
      const pillFilters = [];
      let textStartY = pillY;
      if (subtitleText) {
        const ph = Math.round(6.6 * unit);
        pillFilters.push(b.drawBoxExpr(margin, pillY, Math.round(Math.min(innerW * 0.65, width * 0.56)), ph, ffColor(accentHex, 1)));
        const subStack = await renderStack(b, [subItem(contrastingHex(accentHex))], {
          boxX: margin + Math.round(2.2 * unit), boxW: Math.round(innerW * 0.6), startY: pillY + Math.round(1.5 * unit), align: 'left', gap: 0,
        });
        pillFilters.push(...subStack.filters);
        textStartY = pillY + ph + Math.round(2 * unit);
      }
      const headStack = await renderStack(b, [titleItem(textHex)], {
        boxX: margin, boxW: innerW, startY: textStartY, align, gap: Math.round(1.6 * unit),
      });
      cur = b.applyChain(cur, [...pillFilters, ...headStack.filters]);
      break;
    }
    case 'luxury-editorial': {
      const mat = Math.round(width * 0.055);
      const s1 = b.pad('ls');
      const s2 = b.pad('ls');
      const canvas = b.pad('lc');
      const media = b.pad('lm');
      b.steps.push(`${cur}split${s1}${s2}`);
      b.steps.push(`${s1}${b.drawBoxExpr(0, 0, width, height, ffColor('141311', 1))}${canvas}`);
      const mw = Math.round(width - mat * 2.4);
      const mh = Math.round(height * 0.60);
      const my = pos === 'top' ? Math.round(height * 0.30) : Math.round(height * 0.10);
      const mx = Math.round((width - mw) / 2);
      b.steps.push(`${s2}scale=${mw}:${mh}:force_original_aspect_ratio=increase,crop=${mw}:${mh},setsar=1${media}`);
      cur = b.pad('lo');
      b.steps.push(`${canvas}${media}overlay=x=${mx}:y=${my}${cur}`);
      cur = b.applyChain(cur, [
        b.drawBoxExpr(mat, mat, width - mat * 2, height - mat * 2, ffColor(accentHex, 0.9), 2),
        b.drawBoxExpr(mat + 8, mat + 8, width - (mat + 8) * 2, height - (mat + 8) * 2, ffColor(accentHex, 0.45), 1),
      ]);
      const stack = await renderStack(b, [subItem(accentHex), titleItem(textHex)], {
        boxX: mat + 20, boxW: width - (mat + 20) * 2, startY: pos === 'top' ? Math.round(height * 0.09) : Math.round(height * 0.74), align, gap: Math.round(1.8 * unit),
      });
      cur = b.applyChain(cur, stack.filters);
      break;
    }
    case 'minimal': {
      const framePad = Math.round(shortEdge * 0.055);
      const s1 = b.pad('ms');
      const s2 = b.pad('ms');
      const canvas = b.pad('mc');
      const media = b.pad('mm');
      b.steps.push(`${cur}split${s1}${s2}`);
      b.steps.push(`${s1}${b.drawBoxExpr(0, 0, width, height, ffColor('F4F2EC', 1))}${canvas}`);
      const mh = Math.round(height * 0.62);
      const mw = width - framePad * 2;
      const my = pos === 'top' ? Math.round(height * 0.32) : framePad;
      b.steps.push(`${s2}scale=${mw}:${mh}:force_original_aspect_ratio=increase,crop=${mw}:${mh},setsar=1${media}`);
      cur = b.pad('mo');
      b.steps.push(`${canvas}${media}overlay=x=${framePad}:y=${my}${cur}`);
      const stack = await renderStack(b, [
        { kind: 'rule', colorHex: accentHex, width: Math.round(width * 0.12), height: Math.max(4, Math.round(0.55 * unit)) },
        subItem(accentHex),
        titleItem(safeHex(options.textColor ?? '141413', '141413')),
      ], { boxX: framePad, boxW: mw, startY: pos === 'top' ? framePad : my + mh + Math.round(2.8 * unit), align, gap: Math.round(1.6 * unit) });
      cur = b.applyChain(cur, stack.filters);
      break;
    }
    case 'versus': {
      const bandW = Math.max(48, Math.round(width * 0.14));
      const barH = Math.round(height * 0.25);
      const barY = height - barH;
      cur = b.applyChain(cur, [
        b.drawBoxExpr(0, 0, bandW, height, ffColor(accentHex, 0.88)),
        b.drawBoxExpr(width - bandW, 0, bandW, height, ffColor(secondaryHex, 0.88)),
        b.drawBoxExpr(0, barY, width, barH, ffColor('0B0D12', Math.max(0.55, overlayAlpha))),
      ]);
      const vsFont = await resolveRenderFont('Archivo Black', 400);
      const vsY = Math.round(height * 0.34);
      const vsExpr = b.drawTextExpr({
        text: 'VS',
        fontOption: vsFont.option,
        fontSize: Math.round(9 * unit),
        colorHex: 'FFFFFF',
        boxX: 0,
        boxW: width,
        y: vsY,
        align: 'center',
        outline: true,
        shadow: true,
      });
      const stack = await renderStack(b, [subItem(accentHex), titleItem(textHex)], {
        boxX: margin, boxW: innerW, startY: barY + Math.round(3 * unit), align, gap: Math.round(1.4 * unit),
      });
      cur = b.applyChain(cur, [vsExpr, ...stack.filters]);
      break;
    }
    case 'bold-impact': {
      const slabH = Math.round(height * 0.32);
      const slabY = pos === 'top' ? 0 : pos === 'center' ? Math.round((height - slabH) / 2) : height - slabH;
      cur = b.applyChain(cur, [
        b.drawBoxExpr(0, 0, width, height, ffColor('090A0B', overlayAlpha * 0.45)),
        b.drawBoxExpr(0, slabY, width, slabH, ffColor(accentHex, 0.96)),
      ]);
      const slabContrast = options.textColor ? textHex : contrastingHex(accentHex);
      const stack = await renderStack(b, [subItem(slabContrast), titleItem(slabContrast)], {
        boxX: margin, boxW: innerW, startY: slabY + Math.round(3.5 * unit), align, gap: Math.round(1.6 * unit),
      });
      cur = b.applyChain(cur, stack.filters);
      break;
    }
    case 'glass-modern': {
      const cardH = Math.round(height * 0.28);
      const cardY = yForPos(0.08, 0.36, 0.65);
      cur = b.frostedPanel(cur, { x: margin, y: cardY, w: innerW, h: cardH, bgHex: '141A21', bgAlpha: Math.max(0.35, overlayAlpha) });
      const stack = await renderStack(b, [subItem(accentHex), titleItem(textHex)], {
        boxX: margin + Math.round(3.5 * unit), boxW: innerW - Math.round(7 * unit), startY: cardY + Math.round(3.5 * unit), align, gap: Math.round(1.8 * unit),
      });
      cur = b.applyChain(cur, stack.filters);
      break;
    }
    case 'retro': {
      const mat = Math.round(shortEdge * 0.055);
      const s1 = b.pad('rs');
      const s2 = b.pad('rs');
      const canvas = b.pad('rc');
      const media = b.pad('rm');
      b.steps.push(`${cur}split${s1}${s2}`);
      b.steps.push(`${s1}${b.drawBoxExpr(0, 0, width, height, ffColor('F2E8D5', 1))}${canvas}`);
      const mw = width - mat * 2 - 24;
      const mh = Math.round(height * 0.56);
      const my = pos === 'top' ? Math.round(height * 0.34) : mat + 24;
      b.steps.push(`${s2}scale=${mw}:${mh}:force_original_aspect_ratio=increase,crop=${mw}:${mh},setsar=1,${b.drawBoxExpr(0, 0, mw, mh, ffColor('704214', overlayAlpha * 0.25))},${b.drawBoxExpr(0, 0, mw, mh, ffColor('231E18', 1), 4)}${media}`);
      cur = b.pad('ro');
      b.steps.push(`${canvas}${media}overlay=x=${mat + 12}:y=${my}${cur}`);
      cur = b.applyChain(cur, [b.drawBoxExpr(mat, mat, width - mat * 2, height - mat * 2, ffColor('231E18', 1), 4)]);
      const inkHex = safeHex(options.textColor ?? '231E18', '231E18');
      const stack = await renderStack(b, [subItem(accentHex), titleItem(inkHex)], {
        boxX: mat + 20, boxW: width - (mat + 20) * 2, startY: pos === 'top' ? mat + 24 : my + mh + Math.round(2.8 * unit), align, gap: Math.round(1.5 * unit),
      });
      cur = b.applyChain(cur, stack.filters);
      break;
    }
    case 'clutch': {
      const bandH = Math.round(height * 0.28);
      const bandY = pos === 'top' ? 0 : pos === 'center' ? Math.round((height - bandH) / 2) : height - bandH;
      cur = b.applyChain(cur, [
        b.drawBoxExpr(0, bandY, width, bandH, ffColor('000000', Math.max(0.45, overlayAlpha))),
        b.drawBoxExpr(margin, bandY + Math.round(3 * unit), 10, bandH - Math.round(6 * unit), ffColor(accentHex, 1)),
      ]);
      const stack = await renderStack(b, [subItem(accentHex), titleItem(textHex)], {
        boxX: margin + 24, boxW: innerW - 24, startY: bandY + Math.round(3.8 * unit), align, gap: Math.round(1.4 * unit),
      });
      cur = b.applyChain(cur, stack.filters);
      break;
    }
    case 'highlight':
    default: {
      const bandH = Math.round(height * 0.25);
      const bandY = pos === 'bottom' ? height - bandH : pos === 'center' ? Math.round((height - bandH) / 2) : 0;
      const contrast = options.textColor ? textHex : contrastingHex(accentHex);
      cur = b.applyChain(cur, [b.drawBoxExpr(0, bandY, width, bandH, ffColor(accentHex, Math.max(0.5, overlayAlpha)))]);
      const stack = await renderStack(b, [subItem(contrast), titleItem(contrast)], {
        boxX: margin, boxW: innerW, startY: bandY + Math.round(3.2 * unit), align, gap: Math.round(1.4 * unit),
      });
      cur = b.applyChain(cur, stack.filters);
      break;
    }
  }

  const inputArgs = [];
  if (watermark?.png?.length) {
    const edge = Math.max(16, Math.round(shortEdge * watermark.scale));
    const wMargin = Math.round(shortEdge * 0.035);
    const wx = watermark.pos.endsWith('left') ? String(wMargin) : `W-w-${wMargin}`;
    const wy = watermark.pos.startsWith('top') ? String(wMargin) : `H-h-${wMargin}`;
    const wmPad = b.pad('wm');
    const outPad = b.pad('wmo');
    inputArgs.push('-protocol_whitelist', 'file', '-f', 'png_pipe', '-i', 'watermark.png');
    b.steps.push(
      `[1:v]scale=${edge}:${edge}:force_original_aspect_ratio=decrease,setsar=1,format=rgba,colorchannelmixer=aa=${watermark.opacity.toFixed(3)}${wmPad}`,
    );
    b.steps.push(`${cur}${wmPad}overlay=x=${wx}:y=${wy}:format=auto${outPad}`);
    cur = outPad;
  }

  return {
    filterComplex: b.steps.join(';'),
    outputPad: cur,
    textFiles: b.textFiles,
    extraInputs: inputArgs,
  };
}

export function isLegacyThumbnailRequest(input, rawBody = {}) {
  const legacyTemplates = new Set(['clutch', 'highlight', 'versus']);
  if (!legacyTemplates.has(input.template)) return false;
  const upgradeFields = [
    'aspectRatio', 'subtitle', 'headlineFont', 'headlineSize', 'headlineWeight',
    'textColor', 'accentColor', 'textAlign', 'textPosition', 'outline', 'shadow',
    'overlayOpacity', 'cropX', 'cropY', 'useWatermark',
  ];
  return upgradeFields.every(field => rawBody[field] === undefined);
}

export function resolveAspectDimensions(aspectRatio = '9:16') {
  const ratio = ASPECT_RATIO_MAP[aspectRatio];
  if (!ratio) throw new Error(`Unsupported aspect ratio: ${aspectRatio}`);
  return { width: ratio.width, height: ratio.height };
}

export { THUMBNAIL_STYLE_MAP };
