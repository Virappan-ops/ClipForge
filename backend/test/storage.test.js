import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { storageLocations } from '../src/config/storage.js';
import { copyExport } from '../src/modules/shorts/exportCopy.js';

test('storage roots and export copies remain separate and collision safe', async () => {
  const temp = await mkdtemp(path.join(await realpath(os.tmpdir()),'clipforge storage '));
  try {
    const root = path.join(temp,'managed'), destination = path.join(temp,'exports');
    await mkdir(root); await mkdir(destination);
    assert.equal(storageLocations('./media').root,storageLocations().root);
    assert.deepEqual(storageLocations(root,destination),{root,destination});
    for (const bad of ['relative',path.join(temp,'missing')]) assert.throws(()=>storageLocations(bad));
    assert.throws(()=>storageLocations(root,temp));
    const alias = path.join(temp,'alias');
    await symlink(root,alias,'junction');
    assert.throws(()=>storageLocations(alias));
    const source = path.join(root,'ready.mp4');
    await writeFile(source,'first');
    const short = {userId:'a'.repeat(24),_id:'b'.repeat(24),delivery:1};
    const name = await copyExport(source,short,destination);
    await writeFile(source,'second');
    await assert.rejects(copyExport(source,short,destination),{code:'EXPORT_EXISTS'});
    assert.equal(await readFile(path.join(destination,short.userId,name),'utf8'),'first');
    await assert.rejects(copyExport(source,{...short,userId:'../escape'},destination));
  } finally { await rm(temp,{recursive:true,force:true}); }
});
