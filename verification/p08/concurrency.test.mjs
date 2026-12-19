import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { actor, fixture, input, name, reviewer } from '../../test/postgres/fixture.cjs';
import { installCandidate } from './candidate.mjs';

const permission = [actor.tenantId, reviewer.approverId, 'members.approveRole'];
const scope = "tenant_id=$1 AND subject_type='approver' AND subject_id=$2 AND permission=$3";

async function withdraw(client, original) {
  const { rows } = await client.query(
    `DELETE FROM demo_permissions WHERE ${scope} RETURNING issuance_id`,
    permission,
  );
  assert.deepEqual(rows, [{ issuance_id: original }]);
}

async function reissue(client, original) {
  const { rows } = await client.query(
    `INSERT INTO demo_permissions (tenant_id, subject_type, subject_id, permission)
     VALUES ($1,'approver',$2,$3) RETURNING issuance_id`,
    permission,
  );
  assert.notEqual(rows[0].issuance_id, original);
  return rows[0].issuance_id;
}

// Each test has a private schema and one worker per operation. Identify the
// waiter by a relation it already holds, then check the actual blocking PID.
async function waitForBlock(t, db, blocker, operation) {
  const relation = operation === 'execute' ? 'nestarc_actions' : 'demo_permissions';
  const deadline = performance.now() + 5000;
  do {
    const { rows } = await db.owner.query(
      `SELECT DISTINCT pid FROM pg_locks
        WHERE relation=$1::regclass AND granted AND $2::int = ANY(pg_blocking_pids(pid))`,
      [relation, blocker],
    );
    if (rows.length) {
      assert.equal(rows.length, 1);
      const waiter = rows[0].pid;
      assert.notEqual(waiter, blocker);
      t.diagnostic(`${operation} PID ${waiter} blocked by PID ${blocker}`);
      return waiter;
    }
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail(`No PostgreSQL lock wait observed for ${operation} behind PID ${blocker}`);
}

async function setup(t) {
  const db = await fixture(t);
  const service = await installCandidate(db, 'issuance');
  const { actionId } = await service.propose(actor, name, 'ticket-1', input);
  const approved = await service.decide(reviewer, actionId, 'approve');
  assert.equal(approved.state, 'approved');
  assert.equal(approved.result, null);
  const { rows } = await db.owner.query(
    `SELECT issuance_id, current_setting('server_version') AS version
       FROM demo_permissions WHERE ${scope}`,
    permission,
  );
  const original = rows[0].issuance_id;
  t.diagnostic(`PostgreSQL ${rows[0].version}, approved issuance ${original}`);
  const execute = () => service.execute(actor, actionId);

  // Read one committed snapshot from a separate, tenant-scoped connection.
  // Bound this read as it can run while the test itself holds a lock.
  async function check(issuance, receipt = approved) {
    const n = Number(receipt.state === 'executed');
    const { rows } = await db.store.transaction(actor.tenantId, true, async ({ tx }) => {
      await tx.query("SET LOCAL lock_timeout='5s'");
      return tx.query(
        `SELECT a.state, a.result, m.role, m.version-1 AS changes, b.permission_key AS binding,
                (SELECT issuance_id FROM demo_permissions WHERE ${scope}) AS issuance,
                (SELECT count(*)::int FROM demo_outbox WHERE tenant_id=$1 AND action_id=$5) AS outbox,
                (SELECT count(*)::int FROM nestarc_action_events
                  WHERE tenant_id=$1 AND action_id=$5 AND state='executed') AS executions
           FROM nestarc_actions a
           JOIN approval_bindings b USING (tenant_id, action_id)
           JOIN demo_members m ON m.tenant_id=a.tenant_id AND m.member_id=$4
          WHERE a.tenant_id=$1 AND a.action_id=$5 AND a.approver_id=$2 AND b.approver_id=$2`,
        [...permission, input.memberId, actionId],
      );
    });
    assert.deepEqual(rows, [
      {
        state: receipt.state,
        result: receipt.result,
        role: n ? input.role : 'member',
        changes: n,
        binding: original,
        issuance,
        outbox: n,
        executions: n,
      },
    ]);
  }

  async function replay(receipt, issuance) {
    assert.equal(receipt.actionId, actionId);
    assert.equal(receipt.state, 'executed');
    assert.deepEqual(receipt.result, input);
    await check(issuance, receipt);
    assert.deepEqual(await service.get(actor, actionId), receipt);
    assert.deepEqual(await execute(), receipt);
    await check(issuance, receipt);
  }

  return { db, execute, original, check, replay };
}

// Attach rejection handlers as soon as each operation starts. If observing
// a wait fails, release the gate before draining workers and closing pools.
async function withGate(db, run) {
  const gate = await db.owner.connect();
  const pending = [];
  function start(operation) {
    pending.push(Promise.allSettled([operation]));
    return operation;
  }
  try {
    await gate.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await gate.query("SET LOCAL lock_timeout='5s'");
    const { rows } = await gate.query('SELECT pg_backend_pid() AS pid');
    await run(gate, rows[0].pid, start);
  } catch (error) {
    await gate.query('ROLLBACK');
    throw error;
  } finally {
    gate.release();
    await Promise.all(pending);
  }
}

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
