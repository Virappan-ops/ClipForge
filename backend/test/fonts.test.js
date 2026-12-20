import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fontDirectory, fontFilterPath, resolveCaptionFont, trustedFontFile } from '../src/utils/fonts.js';
import { resolveRenderFont } from '../src/modules/brand/brand.fonts.js';
import { configuredLimit } from '../src/config/resourceLimits.js';
import { checkMediaSpace } from '../src/modules/videos/videos.storage.js';
import { FONT_MAP } from '../../shared/brandTemplates.mjs';

test('trusted font resolution preserves installed Windows fonts and rejects unsafe or missing files', async () => {
  const original = process.env.FONT_DIRECTORY;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'clipforge-fonts-'));
  try {
    delete process.env.FONT_DIRECTORY;
    const caption = await resolveCaptionFont();
    assert.ok(['Arial', 'Liberation Sans', 'DejaVu Sans'].includes(caption.family));
    const brand = await resolveRenderFont('Inter');
    assert.ok(brand.path.startsWith(path.resolve(fontDirectory())));
    for (const id of Object.keys(FONT_MAP)) {
      const font = await resolveRenderFont(id);
      assert.equal(font.fontId, id);
      assert.ok(font.path.startsWith(path.resolve(fontDirectory())));
    }
    assert.equal(fontFilterPath('C:/Windows/Fonts'), String.raw`C\\:/Windows/Fonts`);
    assert.equal(await trustedFontFile('../arial.ttf'), null);
    process.env.FONT_DIRECTORY = directory;
    await assert.rejects(resolveCaptionFont(), /requires Arial/);
    await assert.rejects(resolveRenderFont(), /requires a supported/);
    await writeFile(path.join(directory, 'arial.ttf'), 'not a font file');
    assert.equal(await trustedFontFile('arial.ttf'), null);
    process.env.FONT_DIRECTORY = path.join(directory, '..', 'escape');
    // path.join normalizes; an explicit traversal remains forbidden.
    process.env.FONT_DIRECTORY = directory + '/../../escape';
    assert.throws(fontDirectory, /trusted absolute/);
    process.env.FONT_DIRECTORY = directory + ';filter';
    assert.throws(fontDirectory, /trusted absolute/);
  } finally {
    if (original === undefined) delete process.env.FONT_DIRECTORY; else process.env.FONT_DIRECTORY = original;
    await rm(directory, { recursive:true, force:true });
  }
});

test('resource limits reject invalid configuration and allow an explicit disabled limit', () => {
  const name = 'CLIPFORGE_TEST_LIMIT';
  try {
    assert.equal(configuredLimit(name, 32), 32);
    process.env[name] = '0';
    assert.equal(configuredLimit(name, 32), 0);
    for (const value of ['-1', 'NaN', '1.5', '1000001']) {
      process.env[name] = value;
      assert.throws(() => configuredLimit(name), /integer/);
    }
  } finally { delete process.env[name]; }
});

test('upload disk admission rejects low free space and never hides inspection errors', async () => {
  await assert.rejects(checkMediaSpace('/fixture', 2, async () => ({bavail:256,bsize:4096})), {code:'INSUFFICIENT_STORAGE'});
  await checkMediaSpace('/fixture', 1, async () => ({bavail:256,bsize:4096}));
  const error = Object.assign(new Error('inspection failed'), {code:'EACCES'});
  await assert.rejects(checkMediaSpace('/fixture', 1, async () => { throw error; }), error);
  await checkMediaSpace('/fixture', 0, () => assert.fail('disabled threshold must not inspect'));
});
