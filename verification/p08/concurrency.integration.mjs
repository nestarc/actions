import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { actor } from '../../tests/postgres/fixture.cjs';
import { check as checkFrozen, load } from './frozen/replay.mjs';
import {
  rejection,
  reissue,
  setup,
  waitForBlock,
  withdraw,
  withGate,
} from './postgres-helpers.mjs';

async function failure(task, code) {
  const error = await rejection(task);
  assert.equal(error.code, code);
  if (code === '23514') assert.equal(error.constraint, 'fail_execution');
  return error.code;
}

async function run(t, key) {
  const { db, execute, original, check, replay, approved } = await setup(t);
  const steps = [];
  async function record(command, reply, current = original, receipt = approved) {
    // The separate observer checks binding, result, role, payload and executor
    // as well as these stable fields. Preserve the committed row while blocked.
    const row = await check(current, receipt);
    const grant =
      row.issuance === row.binding ? 'original' : row.issuance === null ? 'absent' : 'reissued';
    const { state, changes, outbox, executions } = row;
    steps.push({ command, reply, state, grant, changes, outbox, executions });
  }
  async function waiting(command, blocker, operation) {
    const pid = await waitForBlock(t, db, blocker, operation);
    await record(command, 'waiting');
    return pid;
  }
  async function retry(receipt, current) {
    await replay(receipt, current);
    await record('replay', 'REPLAY', current, receipt);
  }
  async function restore(receipt = approved) {
    const current = await reissue(db.owner, original);
    await record('reissue', 'INSERT', current, receipt);
    return current;
  }

  await record('approve', approved.state);
  const fail = key === 'worker-rollback';
  if (fail) {
    await db.owner.query(
      "ALTER TABLE nestarc_action_events ADD CONSTRAINT fail_execution CHECK (state <> 'executed')",
    );
  }
  await withGate(db, async (gate, pid, start) => {
    if (['withdraw', 'replace', 'rollback'].includes(key)) {
      await withdraw(gate, original);
      const replacement = key === 'replace' ? await reissue(gate, original) : null;
      const execution = start(execute());
      await waiting(replacement ? 'waitReplace' : 'waitDelete', pid, 'execute');
      if (key === 'rollback') {
        assert.equal((await gate.query('ROLLBACK')).command, 'ROLLBACK');
        const receipt = await execution;
        await record('rollbackDelete', 'COMMIT', original, receipt);
        return retry(receipt, original);
      }
      assert.equal((await gate.query('COMMIT')).command, 'COMMIT');
      // The waiting FOR SHARE started before the new issuance was visible.
      const result = await failure(execution, 'FORBIDDEN');
      await record(replacement ? 'commitReplace' : 'commitDelete', result, replacement);
      const current = replacement ?? (await restore());
      return record('execute', await failure(execute(), 'STALE_PLAN'), current);
    }

    if (key === 'before-lookup') {
      // Pause the earlier delegation lookup, before any approver lock exists.
      await gate.query('SELECT 1 FROM demo_grants WHERE tenant_id=$1 AND grant_id=$2 FOR UPDATE', [
        actor.tenantId,
        actor.grantId,
      ]);
      const execution = start(execute());
      await waiting('waitGrant', pid, 'execute');
      await withdraw(gate, original);
      const current = await reissue(gate, original);
      assert.equal((await gate.query('COMMIT')).command, 'COMMIT');
      return record('replaceBeforeLookup', await failure(execution, 'STALE_PLAN'), current);
    }

    assert.ok(fail || key === 'worker-commit');
    // Stop the event INSERT after authorization, business writes and ledger UPDATE.
    await gate.query('LOCK TABLE nestarc_action_events IN SHARE MODE');
    const execution = start(execute());
    const worker = await waiting('waitEvent', pid, 'execute');
    const deletion = start(withdraw(db.owner, original));
    await waiting('waitWithdrawal', worker, 'withdraw');
    assert.equal((await gate.query('COMMIT')).command, 'COMMIT');
    await deletion;
    if (fail) {
      await record('fail', await failure(execution, '23514'), null);
      await record('execute', await failure(execute(), 'FORBIDDEN'), null);
      const current = await restore();
      await record('execute', await failure(execute(), 'STALE_PLAN'), current);
    } else {
      const receipt = await execution;
      await record('finish', 'COMMIT', null, receipt);
      await retry(receipt, null);
      const current = await restore(receipt);
      await retry(receipt, current);
    }
  });
  return { key, steps };
}

const { inputs } = load('concurrency');
const actual = [];
for (const [i, { key }] of inputs.entries()) {
  test('P08-2 / ' + key, async (t) => {
    actual[i] = await run(t, key);
  });
}
after(() => {
  const paths = actual.map(({ key, steps }) => ({ key, commands: steps.map((s) => s.command) }));
  checkFrozen('concurrency', paths, actual);
});
