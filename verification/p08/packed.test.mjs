import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { pathToFileURL } from 'node:url';
import { prepareAdoption } from '../../scripts/prepare-adoption.mjs';

const observe = checkpoints('packed');

// Use the exact Prisma example lock in a fresh consumer outside the repository.
// Replace the workspace symlink with the tarball and its npm integrity value.
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'actions-p08-packed-')));
process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
function npm(cwd, args, capture = false) {
  const cli = process.env.npm_execpath;
  return execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, {
    cwd,
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
  });
}
const [archive] = JSON.parse(
  npm(process.cwd(), ['pack', '--ignore-scripts', '--json', '--pack-destination', dir], true),
);
assert.match(archive.filename, /^nestarc-actions-[\w.-]+\.tgz$/);
assert.ok(!archive.files.some((f) => f.path.startsWith('verification/')));
const read = (file) => JSON.parse(readFileSync('examples/prisma/' + file, 'utf8'));
const manifest = read('package.json');
const lock = read('package-lock.json');
const spec = 'file:' + archive.filename;
for (const pkg of [manifest, lock.packages['']]) pkg.dependencies['@nestarc/actions'] = spec;
const { engines, peerDependencies } = JSON.parse(readFileSync('package.json', 'utf8'));
delete lock.packages['../..'];
lock.packages['node_modules/@nestarc/actions'] = {
  version: archive.version,
  resolved: spec,
  integrity: archive.integrity,
  engines,
  peerDependencies,
};
writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
for (const file of ['prisma', 'tsconfig.json', 'src/store.ts', 'src/smoke.ts'])
  cpSync('examples/prisma/' + file, join(dir, file), { recursive: true });

npm(dir, [
  'ci',
  '--strict-peer-deps',
  '--ignore-scripts',
  '--include=dev',
  '--prefer-offline',
  '--no-audit',
  '--no-fund',
]);
console.log('Packed Actions', archive.integrity);
observe('pack', {
  name: archive.name,
  verificationFiles: archive.files.filter((f) => f.path.startsWith('verification/')).length,
});
const { observations } = await import(pathToFileURL(prepareAdoption(dir)).href);

test('P08-23 / packed Actions, Prisma, Audit and Outbox share the approval transaction', () => {
  for (const [op, value] of observations) observe(op, value);
  npm(dir, ['run', 'build']);
  cpSync(join(dir, 'dist'), join(dir, 'examples/prisma/dist'), { recursive: true });
  const report = execFileSync(process.execPath, ['examples/prisma/dist/smoke.js'], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  process.stdout.write(report);
  observe(
    'Prisma smoke',
    report.split('\n').find((line) => line.startsWith('Passed:')),
  );
});
