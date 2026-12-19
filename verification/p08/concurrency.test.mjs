import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actor } from '../../test/postgres/fixture.cjs';
import { reissue, setup, waitForBlock, withdraw, withGate } from './postgres-helpers.mjs';

for (const change of ['withdraw', 'replace', 'rollback']) {
  test(`P08-2 / permission change holds the row first / ${change}`, async (t) => {
    const { db, execute, original, check, replay } = await setup(t);
    await withGate(db, async (gate, pid, start) => {
      await withdraw(gate, original);
      const replacement = change === 'replace' ? await reissue(gate, original) : null;
      const execution = start(execute());
      await waitForBlock(t, db, pid, 'execute');
      await check(original);
      if (change === 'rollback') {
        await gate.query('ROLLBACK');
        return replay(await execution, original);
      }
      await gate.query('COMMIT');
      // The waiting FOR SHARE started before the new issuance was visible.
      await assert.rejects(execution, { code: 'FORBIDDEN' });
      await check(replacement);
      const current = replacement ?? (await reissue(db.owner, original));
      await assert.rejects(execute(), { code: 'STALE_PLAN' });
      await check(current);
    });
  });
}

test('P08-2 / reissue commits after execute starts but before its approver lookup', async (t) => {
  const { db, execute, original, check } = await setup(t);
  await withGate(db, async (gate, pid, start) => {
    // Pause the earlier delegation lookup, before any approver lock exists.
    await gate.query('SELECT 1 FROM demo_grants WHERE tenant_id=$1 AND grant_id=$2 FOR UPDATE', [
      actor.tenantId,
      actor.grantId,
    ]);
    const execution = start(execute());
    await waitForBlock(t, db, pid, 'execute');
    await withdraw(gate, original);
    const current = await reissue(gate, original);
    await gate.query('COMMIT');
    await assert.rejects(execution, { code: 'STALE_PLAN' });
    await check(current);
  });
});

for (const fail of [false, true]) {
  test(`P08-2 / execution holds the row first / ${fail ? 'rollback' : 'commit'}`, async (t) => {
    const { db, execute, original, check, replay } = await setup(t);
    if (fail) {
      await db.owner.query(
        "ALTER TABLE nestarc_action_events ADD CONSTRAINT fail_execution CHECK (state <> 'executed')",
      );
    }
    await withGate(db, async (gate, pid, start) => {
      // Stop the event INSERT after authorization, business writes and ledger UPDATE.
      await gate.query('LOCK TABLE nestarc_action_events IN SHARE MODE');
      const execution = start(execute());
      const worker = await waitForBlock(t, db, pid, 'execute');
      const deletion = start(withdraw(db.owner, original));
      await waitForBlock(t, db, worker, 'withdraw');
      await check(original);
      await gate.query('COMMIT');
      await deletion;
      if (fail) {
        await assert.rejects(execution, { code: '23514', constraint: 'fail_execution' });
        await check(null);
        await assert.rejects(execute(), { code: 'FORBIDDEN' });
        const current = await reissue(db.owner, original);
        await assert.rejects(execute(), { code: 'STALE_PLAN' });
        await check(current);
      } else {
        const receipt = await execution;
        await replay(receipt, null);
        const current = await reissue(db.owner, original);
        await replay(receipt, current);
      }
    });
  });
}
