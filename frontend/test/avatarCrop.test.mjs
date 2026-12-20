import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_AVATAR_BYTES,
  MAX_AVATAR_EDGE,
  computeOutputEdge,
  validateAvatarFile,
} from '../src/utils/cropAvatar.js';

test('validateAvatarFile enforces supported types and 5 MiB limit', () => {
  assert.equal(validateAvatarFile(null), 'Choose a valid JPEG, PNG or WebP image');
  assert.equal(validateAvatarFile({ type: 'image/gif', size: 1024 }), 'Choose a valid JPEG, PNG or WebP image');
  assert.equal(validateAvatarFile({ type: 'image/png', size: MAX_AVATAR_BYTES + 1 }), 'Profile picture exceeds 5 MiB');
  assert.equal(validateAvatarFile({ type: 'image/jpeg', size: 2048 }), '');
  assert.equal(validateAvatarFile({ type: 'image/png', size: MAX_AVATAR_BYTES }), '');
  assert.equal(validateAvatarFile({ type: 'image/webp', size: 1024 }), '');
});

test('computeOutputEdge caps square cropped output at 512x512 px', () => {
  assert.equal(computeOutputEdge(1200, 1200), MAX_AVATAR_EDGE);
  assert.equal(computeOutputEdge(512, 512), 512);
  assert.equal(computeOutputEdge(320, 320), 320);
  assert.equal(computeOutputEdge(0, 0), 1);
});
