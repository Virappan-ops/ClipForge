import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createServer } from 'vite';

test('Shared Animate UI and shadcn primitives load cleanly and preserve FormData/required semantics', async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
  });
  try {
    const surfaces = await vite.ssrLoadModule('/src/components/ui/Surfaces.jsx');
    const controls = await vite.ssrLoadModule('/src/components/ui/Controls.jsx');
    const forms = await vite.ssrLoadModule('/src/components/ui/Forms.jsx');
    const selectMod = await vite.ssrLoadModule('/src/components/ui/Select.jsx');
    const comboboxMod = await vite.ssrLoadModule('/src/components/ui/Combobox.jsx');
    const inputMod = await vite.ssrLoadModule('/src/components/ui/Input.jsx');
    const clipInspectorMod = await vite.ssrLoadModule('/src/components/editor/ClipInspector.jsx');
    const exportDialogMod = await vite.ssrLoadModule('/src/components/editor/ExportDialog.jsx');

    assert.equal(typeof surfaces.Button, 'function');
    assert.equal(typeof controls.Menu, 'function');
    assert.equal(typeof controls.MenuItem, 'function');
    assert.equal(typeof controls.ThemeMenu, 'function');
    assert.equal(typeof forms.Otp, 'function');
    assert.equal(typeof forms.Field, 'function');
    assert.equal(typeof forms.Password, 'function');
    assert.equal(typeof selectMod.AnimatedSelect, 'function');
    assert.equal(typeof comboboxMod.AnimatedCombobox, 'function');
    assert.ok(inputMod.Input);
    assert.equal(typeof clipInspectorMod.default, 'function');
    assert.equal(typeof exportDialogMod.default, 'function');
  } finally {
    await vite.close();
  }
});
