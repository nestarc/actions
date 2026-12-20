require('reflect-metadata');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { NestFactory } = require('@nestjs/core');
const { Action, ActionsModule, ActionsService } = require('@nestarc/actions');
const { definition, ReleaseReview } = require('../../examples/release-review.cjs');
const { actor, reviewer, fixture } = require('./fixture.cjs');
const { authorize } = require('./release-worker.cjs');

class ReviewProvider extends ReleaseReview {}
Action(definition)(ReviewProvider);

function standaloneWorker(t, schema) {
  const root = join(__dirname, '../..');
  const work = mkdtempSync(join(tmpdir(), 'actions-review-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  for (const path of [
    'dist/core',
    'dist/postgres',
    'examples/release-review.cjs',
    'tests/postgres/fixture.cjs',
    'tests/postgres/release-worker.cjs',
  ]) {
    cpSync(join(root, path), join(work, path), { recursive: true });
  }
  mkdirSync(join(work, 'node_modules'));
  symlinkSync(join(root, 'node_modules/pg'), join(work, 'node_modules/pg'), 'junction');
  return async (id) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--no-global-search-paths', 'tests/postgres/release-worker.cjs', schema, id],
      { cwd: work, timeout: 15_000 },
    );
    return JSON.parse(stdout);
  };
}

async function review(t) {
  const { store, schema, owner } = await fixture(t);
  await owner.query(`CREATE TABLE demo_releases (
    tenant_id text NOT NULL, candidate_id text NOT NULL, package_name text NOT NULL,
    package_version text NOT NULL, digest text NOT NULL, revision integer NOT NULL,
    reviewed_by text, PRIMARY KEY (tenant_id,candidate_id));
    GRANT SELECT, UPDATE(reviewed_by) ON demo_releases TO ${schema}_app;
    INSERT INTO demo_releases VALUES ('tenant-a','actions-1','@nestarc/actions','0.2.0','digest-1',1,NULL)`);
  const app = await NestFactory.createApplicationContext(
    ActionsModule.register({ actions: [ReviewProvider], authorize, store }),
    { logger: false, abortOnError: false },
  );
  t.after(() => app.close());
  const service = app.get(ActionsService);
  const { actionId } = await service.propose(actor, definition.name, 'review-1', {
    candidateId: 'actions-1',
  });
  const plan = await service.review(reviewer, actionId);
  assert.equal(plan.summary.digest, 'digest-1');
  await service.decide(reviewer, actionId, 'approve');
  return { actionId, service, owner, run: standaloneWorker(t, schema) };
}

test('two isolated Node workers share one Nest-approved review and receipt', async (t) => {
  const { actionId, service, owner, run } = await review(t);
  const [first, second] = await Promise.all([run(actionId), run(actionId)]);
  assert.deepEqual(first.result, { candidateId: 'actions-1', digest: 'digest-1', reviewed: true });
  assert.deepEqual(second, first);
  assert.deepEqual(await service.get(actor, actionId), first);
  const { rows } = await owner.query(`SELECT reviewed_by,
    (SELECT count(*)::int FROM nestarc_action_events WHERE state='executed') AS executions
    FROM demo_releases`);
  assert.deepEqual(rows, [{ reviewed_by: reviewer.approverId, executions: 1 }]);
});

test('a changed artifact invalidates the Nest approval in a standalone worker', async (t) => {
  const { actionId, service, owner, run } = await review(t);
  await owner.query("UPDATE demo_releases SET digest='digest-2', revision=revision+1");
  assert.deepEqual(await run(actionId), { code: 'STALE_PLAN' });
  assert.equal((await service.get(actor, actionId)).state, 'approved');
  assert.equal(
    (await owner.query('SELECT reviewed_by FROM demo_releases')).rows[0].reviewed_by,
    null,
  );
});

test('a Nest revocation stops a standalone worker before it records a review', async (t) => {
  const { actionId, service, owner, run } = await review(t);
  await service.decide(reviewer, actionId, 'revoke');
  assert.deepEqual(await run(actionId), { code: 'APPROVAL_REQUIRED' });
  assert.equal((await service.get(actor, actionId)).state, 'revoked');
  assert.equal(
    (await owner.query('SELECT reviewed_by FROM demo_releases')).rows[0].reviewed_by,
    null,
  );
});
