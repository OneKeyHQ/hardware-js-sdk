// Builds every public package and packs it into <out-dir> with npm pack, which
// runs the same prepack, prepare and postpack scripts as npm publish. Run after
// yarn install and yarn bootstrap; the package-publish build job and the
// /verify rehearsal both run it. --pack-only skips the build.
//
//   node scripts/build-npm-tarballs.mjs <out-dir> [--pack-only]
//
// It writes the checked-out commit into each package.json as gitHead, because
// the tarballs may be published from a run of another commit. Run it in a
// throwaway checkout.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import config from './npm-publish/config.mjs';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'pack-only': { type: 'boolean', default: false } },
});
if (positionals.length !== 1)
  throw new Error('Usage: build-npm-tarballs.mjs <out-dir> [--pack-only]');
const out = resolve(positionals[0]);
mkdirSync(out, { recursive: true });

if (!values['pack-only']) execFileSync('yarn', ['build'], { cwd: root, stdio: 'inherit' });

const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
for (const { name, manifestPath } of await config.workflows['package-publish.yml'].packages(root)) {
  const path = join(root, manifestPath);
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, `${JSON.stringify({ ...manifest, gitHead }, null, 2)}\n`);
  console.log(`Packing ${name}`);
  // Without --workspaces=false npm applies the root .gitignore (dist, build)
  // to workspaces, which drops hd-web-sdk's dist/; lerna packed it.
  execFileSync('npm', ['pack', '--workspaces=false', '--pack-destination', out], {
    cwd: dirname(path),
    stdio: 'inherit',
  });
}
