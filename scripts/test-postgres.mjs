import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';

const catchUpTest = process.argv.includes('--p08-12');
const restoreTest = catchUpTest || process.argv.includes('--p08-11');

function testFiles() {
  if (catchUpTest) return ['verification/p08/catchup.test.mjs'];
  if (restoreTest) return ['verification/p08/restore.test.mjs'];
  if (process.argv.includes('--p08-10')) return ['verification/p08/effect-receipts.test.mjs'];
  if (process.argv.includes('--p08-9')) return ['verification/p08/effects.test.mjs'];
  if (process.argv.includes('--p08-8')) return ['verification/p08/retention.test.mjs'];
  if (process.argv.includes('--p08-7')) return ['verification/p08/delivery.test.mjs'];
  if (process.argv.includes('--p08-6')) return ['verification/p08/recovery.test.mjs'];
  if (process.argv.includes('--p08-5')) return ['verification/p08/workers.test.mjs'];
  if (process.argv.includes('--p08-4')) return ['verification/p08/refinement.test.mjs'];
  if (process.argv.includes('--p08-2')) return ['verification/p08/concurrency.test.mjs'];
  if (process.argv.includes('--p08')) return ['verification/p08/postgres.test.mjs'];
  return readdirSync('test/postgres')
    .filter((name) => name.endsWith('.test.cjs'))
    .sort()
    .map((name) => `test/postgres/${name}`);
}

const tests = testFiles();
if (!tests.length) throw new Error('No PostgreSQL tests found');

// Never fall back to the application's DATABASE_URL.
let url = process.env.ACTIONS_TEST_DATABASE_URL;
let container;
let child;

function docker(args, env = process.env) {
  return execFileSync('docker', args, { encoding: 'utf8', env }).trim();
}

async function startPostgres() {
  const password = randomBytes(24).toString('hex');
  container = docker(
    [
      'run',
      '--rm',
      '--detach',
      '--publish',
      '127.0.0.1::5432',
      '--env',
      'POSTGRES_PASSWORD',
      '--env',
      'POSTGRES_USER=actions_test',
      'postgres:16-alpine',
    ],
    { ...process.env, POSTGRES_PASSWORD: password },
  );
  const address = docker(['port', container, '5432/tcp']);
  if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Unexpected PostgreSQL port binding');
  const connectionString = `postgresql://actions_test:${password}@${address}/actions_test`;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const client = new Client({ connectionString, connectionTimeoutMillis: 1000 });
    try {
      await client.connect();
      return connectionString;
    } catch {
      await delay(250);
    } finally {
      await client.end();
    }
  }
  throw new Error('PostgreSQL did not become ready in 45 seconds');
}

function cleanup() {
  if (container) docker(['rm', '--force', container]);
}
process.once('exit', cleanup);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    if (child) child.kill(signal);
    else process.exit(1);
  });
}

if (restoreTest) {
  // Run pg_dump and pg_restore only inside the server we create for this test.
  console.log('Restore tests use a disposable PostgreSQL 16 container regardless of the test URL.');
  url = await startPostgres();
} else if (!url) {
  console.log('ACTIONS_TEST_DATABASE_URL is unset. Starting a disposable PostgreSQL 16 container.');
  url = await startPostgres();
}

child = spawn(process.execPath, ['--test', ...tests], {
  stdio: 'inherit',
  env: {
    ...process.env,
    ACTIONS_TEST_DATABASE_URL: url,
    ...(restoreTest && { P08_BACKUP_CONTAINER: container }),
  },
});
const [status] = await once(child, 'exit');
process.exitCode = status ?? 1;
