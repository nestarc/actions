import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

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
for (const file of [
  'examples/role-change.cjs',
  'test/postgres/fixture.cjs',
  ...[
    'adoption.test.mjs',
    'legacy-messages.mjs',
    'generation-state.mjs',
    'revision-state.mjs',
    'candidate.mjs',
    'postgres-helpers.mjs',
  ].map((name) => 'verification/p08/' + name),
])
  cpSync(file, join(dir, file));

npm(dir, [
  'ci',
  '--strict-peer-deps',
  '--ignore-scripts',
  '--include=dev',
  '--prefer-offline',
  '--no-audit',
  '--no-fund',
]);
const require = createRequire(join(dir, 'package.json'));
assert.equal(
  require.resolve('@nestarc/actions/postgres'),
  join(dir, 'node_modules/@nestarc/actions/dist/postgres/index.js'),
);
assert.equal(typeof require('@nestarc/actions/postgres').bindApproval, 'function');
require.resolve('@nestarc/actions/sql/003-approval-bindings.sql');
console.log('Packed Actions', archive.integrity);
await import(join(dir, 'verification/p08/adoption.test.mjs'));

test('P08-23 / packed Actions, Prisma, Audit and Outbox share the approval transaction', () => {
  npm(dir, ['run', 'build']);
  cpSync(join(dir, 'dist'), join(dir, 'examples/prisma/dist'), { recursive: true });
  execFileSync(process.execPath, ['examples/prisma/dist/smoke.js'], { cwd: dir, stdio: 'inherit' });
});
