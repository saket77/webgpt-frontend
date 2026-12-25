import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: { slot } } = parseArgs({ options: { slot: { type: 'string', default: 'dev' } } });
if (!['dev', 'qa'].includes(slot)) throw new Error('Use --slot dev or --slot qa');
const app = join(import.meta.dirname, '../apps/extension-host');
const panel = join(app, 'sidepanel-app');
const src = join(app, 'src');
const dist = join(app, 'dist-extension');
const require = createRequire(join(panel, 'package.json'));

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', app], { stdio: 'inherit' });
execFileSync('npm', ['run', 'build'], { cwd: panel, stdio: 'inherit' });
for (const file of ['icons', 'sidepanel.html', 'connect.html', 'connect.css', 'bridge/LICENSE', 'bridge/NOTICE', 'bridge/UPSTREAM.md'])
  cpSync(join(src, file), join(dist, file), { recursive: true });
cpSync(join(panel, 'dist/assets'), join(dist, 'sidepanel-app/dist/assets'), { recursive: true });
const manifest = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8'));
manifest.name = slot === 'qa' ? 'WebGPT (QA)' : 'WebGPT (Dev)';
writeFileSync(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(join(dist, 'slot.js'), `export const SLOT = "${slot}";\nexport const PORT = ${slot === 'qa' ? 4480 : 4380};\n`);
console.log(`Built ${manifest.name} in ${dist}`);
