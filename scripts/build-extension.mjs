import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildTarget } from '../apps/extension-host/build-target.mjs';

const { values } = parseArgs({ options: { slot: { type: 'string' } } });
const { slot, port, name, wsOrigin } = buildTarget(values.slot, process.env.WEBGPT_HOSTED_ORIGIN);
const app = join(import.meta.dirname, '../apps/extension-host');
const panel = join(app, 'sidepanel-app');
const src = join(app, 'src');
const dist = join(app, 'dist-extension');
const require = createRequire(join(panel, 'package.json'));

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', app], { stdio: 'inherit' });
execFileSync('npm', ['run', 'build'], { cwd: panel, stdio: 'inherit' });
for (const file of ['icons', 'sidepanel.html', 'local-connect.html', 'connect.html', 'connect.css', 'bridge/LICENSE', 'bridge/NOTICE', 'bridge/UPSTREAM.md'])
  cpSync(join(src, file), join(dist, file), { recursive: true });
cpSync(join(panel, 'dist/assets'), join(dist, 'sidepanel-app/dist/assets'), { recursive: true });
const manifest = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8'));
manifest.name = name;
if (slot === 'hosted') {
  manifest.action.default_title = name;
  manifest.content_security_policy.extension_pages = `script-src 'self'; object-src 'self'; connect-src ${wsOrigin} ws://127.0.0.1:*`;
}
writeFileSync(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(join(dist, 'slot.js'), `export const SLOT = "${slot}";\n` +
  (port ? `export const PORT = ${port};\n` : '') +
  `export const WS_ORIGIN = ${JSON.stringify(wsOrigin)};\n`);
console.log(`Built ${manifest.name} in ${dist}`);
