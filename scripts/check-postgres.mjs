import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';

const twoServerTest = [
  ['--p08-21', 'external', 'external-restore'],
  ['--p08-20', 'gaps', 'gaps-restore'],
  ['--p08-17', 'producer', 'producer-restore'],
  ['--p08-16', 'generation', 'generation-restore'],
  ['--p08-15', 'revision', 'revision-restore'],
  ['--p08-14', 'visibility', 'visibility-restore'],
  ['--p08-13', 'durability', 'durable-restore'],
].find(([flag]) => process.argv.includes(flag));
const clusterTest = [
  ['--p08-18', 'failover'],
  ['--p08-19', 'fencing'],
].find(([flag]) => process.argv.includes(flag));
const catchUpTest = process.argv.includes('--p08-12');
const restoreTest = catchUpTest || process.argv.includes('--p08-11');

function testFiles() {
  if (process.argv.includes('--p08-23')) return ['verification/p08/packed.integration.mjs'];
  if (clusterTest) return [`verification/p08/${clusterTest[1]}.integration.mjs`];
  if (twoServerTest) return [`verification/p08/${twoServerTest[1]}.integration.mjs`];
  if (catchUpTest) return ['verification/p08/catchup.integration.mjs'];
  if (restoreTest) return ['verification/p08/restore.integration.mjs'];
  if (process.argv.includes('--p08-10'))
    return ['verification/p08/effect-receipts.integration.mjs'];
  if (process.argv.includes('--p08-9')) return ['verification/p08/effects.integration.mjs'];
  if (process.argv.includes('--p08-8')) return ['verification/p08/retention.integration.mjs'];
  if (process.argv.includes('--p08-7')) return ['verification/p08/delivery.integration.mjs'];
  if (process.argv.includes('--p08-6')) return ['verification/p08/recovery.integration.mjs'];
  if (process.argv.includes('--p08-5')) return ['verification/p08/workers.integration.mjs'];
  if (process.argv.includes('--p08-4')) return ['verification/p08/refinement.integration.mjs'];
  if (process.argv.includes('--p08-2')) return ['verification/p08/concurrency.integration.mjs'];
  if (process.argv.includes('--p08')) return ['verification/p08/postgres.integration.mjs'];
  return readdirSync('tests/postgres')
    .filter((name) => name.endsWith('.spec.cjs'))
    .sort()
    .map((name) => `tests/postgres/${name}`);
}

const tests = testFiles();
if (!tests.length) throw new Error('No PostgreSQL tests found');

const containers = new Set();
let observationDir;
let child;
let interrupted = false;

function docker(args, env = process.env) {
  return execFileSync('docker', args, { encoding: 'utf8', env }).trim();
}

async function startPostgres() {
  const password = randomBytes(24).toString('hex');
  const container = docker(
    [
      'run',
      // The two-server tests restart the archive. Keep its data volume until cleanup.
      ...(twoServerTest || clusterTest ? [] : ['--rm']),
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
  if (!/^[a-f0-9]{64}$/.test(container)) throw new Error('Unexpected Docker container ID');
  containers.add(container);
  const url = await waitForPostgres(container, password);
  return { container, password, url };
}

async function waitForPostgres(container, password) {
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

function removePostgres(container) {
  if (!containers.has(container)) throw new Error('Unknown test container');
  docker(['rm', '--force', '--volumes', container]);
  containers.delete(container);
}

function cleanup() {
  for (const container of containers) {
    try {
      removePostgres(container);
    } catch {
      console.error('Failed to remove PostgreSQL test container', container);
      process.exitCode = 1;
    }
  }
  if (observationDir) rmSync(observationDir, { recursive: true, force: true });
}
process.once('exit', cleanup);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    interrupted = true;
    if (child) child.kill(signal);
    else process.exit(1);
  });
}

async function runTests(files, env) {
  child = spawn(process.execPath, ['--test', ...files], { stdio: 'inherit', env });
  const [status] = await once(child, 'exit');
  child = undefined;
  return interrupted ? 1 : (status ?? 1);
}

async function testDurability() {
  observationDir = mkdtempSync(join(tmpdir(), 'actions-p08-durability-'));
  const env = {
    ...process.env,
    P08_OBSERVATIONS: join(observationDir, 'observations.json'),
    P08_ARCHIVE_DATABASE: 'p08_archive_' + randomBytes(16).toString('hex'),
  };
  delete env.DATABASE_URL;
  delete env.P08_ARCHIVE_URL;
  const source = await startPostgres();
  const archive = await startPostgres();
  const a = source.container.slice(0, 12);
  const b = archive.container.slice(0, 12);
  const stage = twoServerTest[0].slice(2).toUpperCase();
  console.log(`${stage} started disposable PostgreSQL 16 servers A=${a} and B=${b}.`);
  const status = await runTests(tests, {
    ...env,
    ACTIONS_TEST_DATABASE_URL: source.url,
    P08_BACKUP_CONTAINER: source.container,
    P08_ARCHIVE_URL: archive.url,
  });
  if (status !== 0) return status;

  removePostgres(source.container);
  console.log(`Removed source A=${a} and its data volume.`);
  docker(['kill', '--signal=KILL', archive.container]);
  console.log(`Sent SIGKILL to archive B=${b}.`);
  docker(['start', archive.container]);
  const url = await waitForPostgres(archive.container, archive.password);
  console.log(`Archive B=${b} accepted connections after restart. Starting a new test process.`);
  const recovery = twoServerTest[2];
  return runTests([`verification/p08/${recovery}.integration.mjs`], {
    ...env,
    ACTIONS_TEST_DATABASE_URL: url,
    P08_BACKUP_CONTAINER: archive.container,
  });
}

if (clusterTest) {
  const nodes = [];
  for (let i = 0; i < 3; i++) nodes.push(await startPostgres());
  console.log(
    'Disposable PostgreSQL primary, standby and witness',
    nodes.map((n) => n.container.slice(0, 12)).join(' '),
  );
  const clusterEnv = () => ({
    ...process.env,
    P08_CLUSTER: JSON.stringify(nodes.map(({ url }) => url)),
  });
  process.exitCode = await runTests(tests, clusterEnv());
  if (process.exitCode === 0 && clusterTest[1] === 'failover') {
    removePostgres(nodes[0].container);
    nodes[0].url = null;
    for (const node of nodes.slice(1)) {
      docker(['kill', '--signal=KILL', node.container]);
      docker(['start', node.container]);
      node.url = await waitForPostgres(node.container, node.password);
    }
    console.log('Primary volume removed. Standby and witness restarted after SIGKILL.');
    process.exitCode = await runTests(
      ['verification/p08/failover-restore.integration.mjs'],
      clusterEnv(),
    );
  }
} else if (twoServerTest) {
  process.exitCode = await testDurability();
} else {
  // Never fall back to the application's DATABASE_URL.
  const env = { ...process.env };
  if (restoreTest || process.argv.includes('--p08-23') || !env.ACTIONS_TEST_DATABASE_URL) {
    console.log(
      restoreTest || process.argv.includes('--p08-23')
        ? 'Using a disposable PostgreSQL 16 container regardless of the test URL.'
        : 'ACTIONS_TEST_DATABASE_URL is unset. Starting a disposable PostgreSQL 16 container.',
    );
    const { container, url } = await startPostgres();
    env.ACTIONS_TEST_DATABASE_URL = url;
    if (restoreTest) env.P08_BACKUP_CONTAINER = container;
  }
  process.exitCode = await runTests(tests, env);
}
