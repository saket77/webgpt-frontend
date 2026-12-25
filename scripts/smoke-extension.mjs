import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = join(import.meta.dirname, '../apps/extension-host/dist-extension');
const manifest = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8'));
const { SLOT, PORT } = await import(pathToFileURL(join(dist, 'slot.js')));
assert.ok(['dev', 'qa'].includes(SLOT));
assert.equal(PORT, SLOT === 'qa' ? 4480 : 4380);
assert.equal(manifest.name, SLOT === 'qa' ? 'WebGPT (QA)' : 'WebGPT (Dev)');
assert.deepEqual(manifest.permissions, ['debugger', 'tabs', 'tabGroups', 'storage', 'sidePanel', 'alarms']);
for (const key of ['content_scripts', 'host_permissions', 'externally_connectable', 'web_accessible_resources', 'key'])
  assert.equal(manifest[key], undefined, key);
for (const file of [
  manifest.background.service_worker, manifest.side_panel.default_path, manifest.icons[128],
  'connect.html', 'connect.css', 'connect.js', 'bridge/clientSession.js',
  'bridge/LICENSE', 'bridge/NOTICE', 'bridge/UPSTREAM.md',
  'sidepanel-app/dist/assets/index.js', 'sidepanel-app/dist/assets/index.css',
]) assert.ok(existsSync(join(dist, file)), 'Missing ' + file);

for (const file of readdirSync(dist, { recursive: true })) {
  if (!file.endsWith('.js') || file.startsWith('sidepanel-app/')) continue;
  const source = readFileSync(join(dist, file), 'utf8');
  for (const [, imported] of source.matchAll(/from ['"](.+?)['"]/g)) {
    assert.ok(imported.startsWith('./') && existsSync(join(dist, dirname(file), imported)),
      'Unresolved worker or picker import ' + imported);
  }
}
console.log(manifest.name + ' extension smoke checks passed.');
