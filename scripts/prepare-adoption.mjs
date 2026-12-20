import assert from 'node:assert/strict';
import { cpSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the P08-23 tests outside the tarball. Both release CI and the standalone
// experiment exercise the adapter installed in the temporary consumer.
export function prepareAdoption(dir) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const require = createRequire(join(dir, 'package.json'));
  assert.equal(
    require.resolve('@nestarc/actions/postgres'),
    join(realpathSync(dir), 'node_modules/@nestarc/actions/dist/postgres/index.js'),
  );
  assert.equal(typeof require('@nestarc/actions/postgres').bindApproval, 'function');
  require.resolve('@nestarc/actions/sql/003-approval-bindings.sql');

  const entry = 'verification/p08/adoption.integration.mjs';
  for (const file of [
    entry,
    'examples/role-change.cjs',
    'tests/postgres/fixture.cjs',
    'verification/p08/legacy-messages.mjs',
    'verification/p08/generation-state.mjs',
    'verification/p08/revision-state.mjs',
    'verification/p08/candidate.mjs',
    'verification/p08/postgres-helpers.mjs',
  ])
    cpSync(join(root, file), join(dir, file));
  return join(dir, entry);
}
