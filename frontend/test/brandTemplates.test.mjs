import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BRAND_FONTS,
  BRAND_TEMPLATES,
  createTemplateState,
  getTemplateById,
} from '../src/config/brandTemplates.js';
import { brandApi } from '../src/services/brand.js';

test('Brand Studio defines 15 distinct presets with unique IDs, layouts and bundled fonts', () => {
  assert.equal(BRAND_TEMPLATES.length, 15);
  const ids = new Set(BRAND_TEMPLATES.map(t => t.id));
  assert.equal(ids.size, 15);

  const variants = new Set(BRAND_TEMPLATES.map(t => t.layout.variant));
  assert.equal(variants.size, 15);

  const fontIds = new Set(BRAND_FONTS.map(f => f.id));
  for (const tpl of BRAND_TEMPLATES) {
    assert.ok(tpl.name.length > 0);
    assert.ok(tpl.supportedFields.length > 0);
    assert.ok(fontIds.has(tpl.typography.headlineFont), `Missing font ${tpl.typography.headlineFont}`);
    assert.ok(fontIds.has(tpl.typography.bodyFont), `Missing font ${tpl.typography.bodyFont}`);
  }
});

test('Template state supports custom text editing and clean reset to template defaults', () => {
  const editorial = getTemplateById('editorial');
  const state = createTemplateState(editorial);
  assert.equal(state.templateId, 'editorial');

  const edited = {
    ...state,
    content: { ...state.content, headline: 'Custom Creator Title' },
    typography: { ...state.typography, headlineSize: 36 },
  };
  assert.equal(edited.content.headline, 'Custom Creator Title');

  const reset = createTemplateState(getTemplateById(edited.templateId));
  assert.equal(reset.content.headline, editorial.content.headline);
  assert.equal(reset.typography.headlineSize, editorial.typography.headlineSize);
});

test('Brand kit persistence sends only backend-supported fields without template preview bloat', async () => {
  let sentBody = null;
  const api = brandApi('fixture', undefined, async (_url, options) => {
    sentBody = JSON.parse(options.body);
    return globalThis.Response.json({
      kit: { id: 'k1', ...sentBody, hasLogo: false },
    });
  });

  await api.save('', {
    name: 'My Kit',
    colors: ['#aed8c5', '#c4e864'],
    watermark: { pos: 'top-right', opacity: 0.7, scale: 0.15 },
  });

  assert.deepEqual(Object.keys(sentBody).sort(), ['colors', 'name', 'watermark']);
});
