import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Use the existing consumer locks. Keep Prisma and both companions out of
// the Actions package and leave the developer's example installation alone.
export function installDeliveryDependencies() {
  const dir = mkdtempSync(join(tmpdir(), 'actions-p08-delivery-'));
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  const example = new URL('../../examples/prisma/', import.meta.url);
  const read = (file) => JSON.parse(readFileSync(new URL(file, example), 'utf8'));
  const manifest = read('package.json');
  const lock = read('package-lock.json');
  const nest11 = read('../../tests/consumers/nest11/package-lock.json');
  const inbox = nest11.packages['node_modules/@nestarc/inbox'];
  lock.packages['node_modules/@nestarc/inbox'] = inbox;
  // Actions itself is loaded from the root build by the PostgreSQL fixture.
  for (const entry of [manifest, lock.packages['']]) {
    delete entry.dependencies['@nestarc/actions'];
    entry.dependencies['@nestarc/inbox'] = inbox.version;
  }
  delete lock.packages['node_modules/@nestarc/actions'];
  delete lock.packages['../..'];
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
  for (const file of ['prisma', 'tsconfig.json']) {
    cpSync(new URL(file, example), join(dir, file), { recursive: true });
  }
  const npm = (...args) => {
    const options = { cwd: dir, stdio: 'inherit' };
    const cli = process.env.npm_execpath;
    if (cli) execFileSync(process.execPath, [cli, ...args], options);
    else execFileSync('npm', args, options);
  };
  npm(
    'ci',
    '--strict-peer-deps',
    '--include=dev',
    '--ignore-scripts',
    '--prefer-offline',
    '--no-audit',
    '--no-fund',
  );
  npm('run', 'build');
  console.log('Outbox', manifest.dependencies['@nestarc/outbox'], 'Inbox', inbox.version);
  return createRequire(join(dir, 'package.json'));
}
