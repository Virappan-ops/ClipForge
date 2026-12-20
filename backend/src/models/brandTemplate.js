import { z } from 'zod';
import { BRAND_TEMPLATES, BRAND_FONTS, FONT_MAP } from '../../../shared/brandTemplates.mjs';

const font = z.enum(BRAND_FONTS.map(item => item.id));
const color = z.string().regex(/^#[a-f\d]{6}$/i);
const typography = z.strictObject({
  headlineFont: font, bodyFont: font,
  headlineSize: z.int().min(14).max(42), headlineWeight: z.int(),
  letterSpacing: z.number().min(-0.05).max(0.2), lineHeight: z.number().min(0.88).max(1.5),
  textAlign: z.enum(['left','center','right']), textPosition: z.enum(['top','center','bottom']),
  outline: z.boolean(), shadow: z.boolean(),
}).refine(value => FONT_MAP[value.headlineFont].weights.includes(value.headlineWeight));

export const templateInput = z.discriminatedUnion('templateId', BRAND_TEMPLATES.map(template =>
  z.strictObject({
    templateId: z.literal(template.id),
    content: z.strictObject(Object.fromEntries(template.supportedFields.map(key =>
      [key, z.string().max(key === 'caption' ? 180 : 100)]))),
    typography,
    colors: z.strictObject({ text: color, accent: color, background: color, frameBg: color,
      bgOpacity: z.int().min(0).max(100) }),
    visibility: z.strictObject(Object.fromEntries(Object.keys(template.visibility).map(key => [key,z.boolean()]))),
    splitRatio: z.int().min(35).max(72),
  })
));
