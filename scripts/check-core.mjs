import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Compile outside the checkout so Node and TypeScript cannot walk up to our Nest installation.
const root = fileURLToPath(new URL('../', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'actions-core-'));
try {
  for (const path of ['src/core', 'src/postgres', 'tests/consumers/core.spec.ts']) {
    cpSync(join(root, path), join(work, path), { recursive: true });
  }
  const config = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'));
  config.include.push('tests/consumers/core.spec.ts');
  Object.assign(config.compilerOptions, {
    rootDir: '.',
    typeRoots: [join(root, 'node_modules/@types')],
    experimentalDecorators: false,
    emitDecoratorMetadata: false,
  });
  writeFileSync(join(work, 'tsconfig.json'), JSON.stringify(config));
  const run = (...args) =>
    execFileSync(process.execPath, ['--no-global-search-paths', ...args], {
      cwd: work,
      stdio: 'inherit',
    });
  run(join(root, 'node_modules/typescript/bin/tsc'), '-p', '.');
  run('--test', 'dist/tests/consumers/core.spec.js');
} finally {
  rmSync(work, { recursive: true, force: true });
}
