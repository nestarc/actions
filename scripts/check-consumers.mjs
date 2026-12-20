import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { parseArgs } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAdoption } from './prepare-adoption.mjs';

const { values } = parseArgs({
  options: {
    'outbox-candidate': { type: 'string' },
    'candidate-dir': { type: 'string' },
    'pack-destination': { type: 'string' },
    published: { type: 'boolean' },
    recovery: { type: 'boolean' },
  },
});
const candidates = values['candidate-dir'];
const localOutbox = values['outbox-candidate'];
const destination = values['pack-destination'];
const published = values.published;
if ([published, candidates, localOutbox].filter((v) => v !== undefined).length > 1)
  throw new Error('Choose one of --published, --candidate-dir or --outbox-candidate');
if (values.recovery && !candidates && !published)
  throw new Error('--recovery needs --published or --candidate-dir');
const companions = ['outbox', 'audit-log', 'tenancy', 'idempotency'];
const registry = 'https://registry.npmjs.org/';
const outboxPath = 'node_modules/@nestarc/outbox';
const root = fileURLToPath(new URL('../', import.meta.url));
const fixtures = join(root, 'tests', 'consumers');
const releases = published
  ? JSON.parse(readFileSync(join(fixtures, 'published.json'), 'utf8'))
  : null;
const work = mkdtempSync(join(tmpdir(), 'nestarc-actions-consumers-'));
// Keep unpublished archives out of npm's persistent registry cache.
const localCache = ['--cache', join(work, 'npm-cache')];
const strict = ['--strict-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund'];

function npm(cwd, args, capture = false) {
  const options = {
    cwd,
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    encoding: 'utf8',
  };
  return process.env.npm_execpath
    ? execFileSync(process.execPath, [process.env.npm_execpath, ...args], options)
    : execFileSync('npm', args, options);
}

function sha512(bytes) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64');
}

// Reuse the exact registry URL and integrity already committed for the second
// Outbox release. The rest of the NestJS 11 dependency graph stays pinned.
function pinOutbox(dir, release) {
  const manifestFile = join(dir, 'package.json');
  const lockFile = join(dir, 'package-lock.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
  manifest.dependencies['@nestarc/outbox'] = release.version;
  lock.packages[''].dependencies['@nestarc/outbox'] = release.version;
  lock.packages[outboxPath] = release;
  writeFileSync(manifestFile, JSON.stringify(manifest));
  writeFileSync(lockFile, JSON.stringify(lock));
}
function lockedPackages(dir) {
  const { packages } = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  const candidate = packages['node_modules/@nestarc/actions'];
  delete packages[''];
  delete packages['node_modules/@nestarc/actions'];
  return { candidate, packages };
}

// Preserve the released fixture lockfiles. Only edit disposable copies.
function prepareCompanions(dir, name) {
  const manifestFile = join(dir, 'package.json');
  const lockFile = join(dir, 'package-lock.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
  const pinned = lockedPackages(join(fixtures, 'nest11')).packages;
  function add(pkg) {
    const key = 'node_modules/' + pkg;
    const entry = pinned[key];
    lock.packages[key] = entry;
    manifest.dependencies[pkg] = entry.version;
    lock.packages[''].dependencies[pkg] = entry.version;
  }
  if (name === 'nest12') {
    // The baseline omits tenancy. Reuse its locked transitive dependencies.
    add('@opentelemetry/api');
    for (const [key, entry] of Object.entries(pinned)) {
      if (!key.startsWith('node_modules/@nestarc/')) lock.packages[key] ??= entry;
    }
  }
  if (name === 'recovery') {
    add('@nestarc/inbox');
    // Idempotency also consumes the fixture's dev-only pg types as an optional peer.
    const types = lock.packages['node_modules/@types/pg'];
    delete types.dev;
    types.devOptional = true;
    delete manifest.dependencies['@nestarc/actions'];
    delete lock.packages[''].dependencies['@nestarc/actions'];
    delete lock.packages['node_modules/@nestarc/actions'];
    delete lock.packages['../..'];
  }
  writeFileSync(manifestFile, JSON.stringify(manifest));
  writeFileSync(lockFile, JSON.stringify(lock));
}

function install(name, archive, { release, local = false, all = false } = {}) {
  const dir = mkdtempSync(join(work, name + '-'));
  const fixture = name === 'recovery' ? join(root, 'examples', 'prisma') : join(fixtures, name);
  for (const file of ['package.json', 'package-lock.json']) {
    copyFileSync(join(fixture, file), join(dir, file));
  }
  if (release) pinOutbox(dir, release);
  if (all) prepareCompanions(dir, name);
  const expected = lockedPackages(dir).packages;
  const modules = all ? companions : local ? ['outbox'] : [];
  const specs = modules.map((pkg) =>
    published ? '@nestarc/' + pkg + '@' + releases[pkg].version : '../' + pkg + '-candidate.tgz',
  );
  const source = published ? ['--registry=' + registry, '--prefer-online'] : ['--offline'];

  npm(dir, [
    'install',
    ...strict,
    ...localCache,
    '--package-lock-only',
    ...source,
    '--save-exact',
    '../' + archive.filename,
    ...specs,
  ]);
  const { candidate, packages } = lockedPackages(dir);
  assert.equal(candidate.version, archive.version);
  assert.equal(candidate.integrity, archive.integrity, 'Expected the freshly packed candidate');
  for (const pkg of modules) {
    const key = 'node_modules/@nestarc/' + pkg;
    if (published) {
      const { version, integrity } = releases[pkg];
      const url = registry + '@nestarc/' + pkg + '/-/' + pkg + '-' + version + '.tgz';
      assert.equal(packages[key]?.version, version, pkg);
      assert.equal(packages[key].resolved, url, pkg);
      assert.match(integrity, /^sha512-/);
      assert.equal(packages[key].integrity, integrity, pkg);
    } else {
      const bytes = readFileSync(join(work, pkg + '-candidate.tgz'));
      assert.equal(
        packages[key]?.integrity,
        sha512(bytes),
        'Expected the supplied ' + pkg + ' tarball',
      );
    }
    expected[key] = packages[key];
  }
  assert.deepEqual(packages, expected, 'Consumer lock drifted');
  const publicInstall = published ? [...localCache, '--registry=' + registry] : [];
  npm(dir, ['ci', ...strict, '--include=dev', ...publicInstall]);
  npm(dir, ['ls', '--all'], true);
  return { dir, packages };
}

function verify(name, archive, options = {}) {
  const { dir, packages } = install(name, archive, options);
  const conditional = options.local || options.all;
  const extras = name === 'nest11' ? ['extras'] : [];
  if (options.all) extras.push('candidates');
  copyFileSync(join(fixtures, 'consumer.ts'), join(dir, 'consumer.ts'));
  for (const extra of extras)
    copyFileSync(
      join(fixtures, extra === 'extras' ? name : '', extra + '.ts'),
      join(dir, extra + '.ts'),
    );

  execFileSync(
    process.execPath,
    [
      'node_modules/typescript/bin/tsc',
      '--module',
      'NodeNext',
      '--target',
      'ES2022',
      '--types',
      'node',
      '--strict',
      '--experimentalDecorators',
      '--emitDecoratorMetadata',
      'consumer.ts',
      ...extras.map((extra) => extra + '.ts'),
    ],
    { cwd: dir, stdio: 'inherit' },
  );
  for (const entry of ['consumer', ...extras]) {
    const args = [entry + '.js'];
    if (conditional) args.push('--expect-conditional-retry');
    execFileSync(process.execPath, args, { cwd: dir, stdio: 'inherit' });
  }
  console.log(
    name +
      ' / Outbox ' +
      packages[outboxPath].version +
      (published ? ' (npm)' : conditional ? ' (candidate)' : '') +
      ' packed consumer passed',
  );
}

try {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const [archive] = JSON.parse(
    npm(
      root,
      ['pack', ...localCache, '--json', '--ignore-scripts', '--pack-destination', work],
      true,
    ),
  );
  assert.equal(manifest.name, '@nestarc/actions');
  assert.equal(archive.name, manifest.name);
  assert.equal(archive.version, manifest.version);
  assert.equal(archive.filename, `nestarc-actions-${manifest.version}.tgz`);
  // Fail on a missing declaration or migration, or stale build output left in dist.
  const expected = [
    'package.json',
    'LICENSE',
    'README.md',
    'CHANGELOG.md',
    'sql/001-actions.sql',
    'sql/002-expiry-index.sql',
    'sql/002-expiry-index.down.sql',
    'sql/003-approval-bindings.sql',
  ];
  for (const file of readdirSync(join(root, 'src'), { recursive: true })) {
    if (!file.endsWith('.ts')) continue;
    const stem = file.slice(0, -3).replaceAll('\\', '/');
    expected.push('dist/' + stem + '.js', 'dist/' + stem + '.d.ts');
  }
  assert.deepEqual(
    archive.files.map(({ path }) => path).sort(),
    expected.sort(),
    'Unexpected npm package contents',
  );
  assert.doesNotMatch(archive.filename, /[/\\]/);
  if (candidates) {
    const files = readdirSync(candidates);
    for (const pkg of companions) {
      const matching = files.filter(
        (f) => f.startsWith('nestarc-' + pkg + '-') && f.endsWith('.tgz'),
      );
      assert.equal(matching.length, 1, 'Expected one npm pack archive for ' + pkg);
      copyFileSync(join(candidates, matching[0]), join(work, pkg + '-candidate.tgz'));
    }
  }
  if (published || candidates) {
    if (published)
      console.log('npm:', companions.map((pkg) => pkg + '@' + releases[pkg].version).join(', '));
    verify('nest11', archive, { all: true });
    verify('nest12', archive, { all: true });
    if (values.recovery) {
      const { dir } = install('recovery', archive, { all: true });
      execFileSync(process.execPath, ['--test', prepareAdoption(dir)], {
        cwd: dir,
        stdio: 'inherit',
      });
      const example = join(root, 'examples', 'prisma');
      for (const file of ['prisma', 'tsconfig.json', 'src/store.ts', 'src/smoke.ts']) {
        cpSync(join(example, file), join(dir, file), { recursive: true });
      }
      for (const file of ['report-retry.cjs', 'outbox-retry.cjs', 'role-change.cjs']) {
        copyFileSync(join(root, 'examples', file), join(dir, file));
      }
      // Preserve the example's relative import of ../../role-change.cjs.
      copyFileSync(join(fixtures, 'recovery.cjs'), join(dir, 'recovery.cjs'));
      npm(dir, ['run', 'build']);
      cpSync(join(dir, 'dist'), join(dir, 'prisma', 'dist'), { recursive: true });
      execFileSync(process.execPath, ['prisma/dist/smoke.js'], { cwd: dir, stdio: 'inherit' });
      execFileSync(process.execPath, ['recovery.cjs'], { cwd: dir, stdio: 'inherit' });
    }
  } else {
    verify('nest11', archive);
    const release = lockedPackages(join(fixtures, 'nest12')).packages[outboxPath];
    verify('nest11', archive, { release });
    verify('nest12', archive);
  }
  if (localOutbox !== undefined) {
    copyFileSync(localOutbox, join(work, 'outbox-candidate.tgz'));
    verify('nest11', archive, { local: true });
  }
  if (destination !== undefined) {
    const bytes = readFileSync(join(work, archive.filename));
    assert.equal(sha512(bytes), archive.integrity, 'Actions tarball changed during verification');
    const output = join(destination, archive.filename);
    mkdirSync(destination, { recursive: true });
    writeFileSync(output, bytes, { flag: 'wx' });
    console.log('Saved verified tarball', output, archive.integrity);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
