import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { actor, fixture, input, name, reviewer } from '../../tests/postgres/fixture.cjs';
import { installCandidate } from './candidate.mjs';

const permission = [actor.tenantId, reviewer.approverId, 'members.approveRole'];
const scope = "tenant_id=$1 AND subject_type='approver' AND subject_id=$2 AND permission=$3";

// An error-shaped fulfillment must never count as a rejected operation.
export async function rejection(task) {
  let reason;
  await assert.rejects(task, (error) => {
    reason = error;
    return true;
  });
  return reason;
}

export async function withdraw(client, original, example = false) {
  const { rows } = await client.query(
    `DELETE FROM demo_permissions WHERE ${scope}
       RETURNING ${example ? 'approval_key' : 'issuance_id'} AS issuance_id`,
    permission,
  );
  assert.deepEqual(rows, [{ issuance_id: original }]);
}

export async function reissue(client, original, example = false) {
  const { rows } = await client.query(
    `INSERT INTO demo_permissions (tenant_id, subject_type, subject_id, permission)
     VALUES ($1,'approver',$2,$3) RETURNING ${example ? 'approval_key' : 'issuance_id'} AS issuance_id`,
    permission,
  );
  assert.notEqual(rows[0].issuance_id, original);
  return rows[0].issuance_id;
}

// Each test has a private schema and one worker per operation. Identify the
// waiter by a relation it already holds, then check the actual blocking PID.
export async function waitForBlock(t, db, blocker, operation, waiterPid, waitingRelation) {
  const relation = operation === 'execute' ? 'nestarc_actions' : 'demo_permissions';
  const deadline = performance.now() + 5000;
  do {
    const { rows } = await db.owner.query(
      `SELECT DISTINCT held.pid FROM pg_locks held
        WHERE held.relation=$1::regclass AND held.granted
          AND $2::int = ANY(pg_blocking_pids(held.pid))
          AND ($3::regclass IS NULL OR EXISTS (
            SELECT 1 FROM pg_locks pending
             WHERE pending.pid=held.pid AND NOT pending.granted
               AND pending.relation=$3::regclass
          ))`,
      [relation, blocker, waitingRelation ?? null],
    );
    if (rows.length) {
      assert.equal(rows.length, 1);
      const waiter = rows[0].pid;
      assert.notEqual(waiter, blocker);
      if (waiterPid !== undefined) assert.equal(waiter, waiterPid);
      t.diagnostic(`${operation} PID ${waiter} blocked by PID ${blocker}`);
      return waiter;
    }
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail(`No PostgreSQL lock wait observed for ${operation} behind PID ${blocker}`);
}

export async function setup(t, example = false) {
  const db = await fixture(t);
  const service = example ? db.service : await installCandidate(db, 'issuance');
  const key = example ? 'approval_key' : 'issuance_id';
  const bindings = example ? 'nestarc_approval_bindings' : 'approval_bindings';
  const saved = example ? 'issuance_id' : 'permission_key';
  const { actionId } = await service.propose(actor, name, 'ticket-1', input);
  const approved = await service.decide(reviewer, actionId, 'approve');
  assert.equal(approved.state, 'approved');
  assert.equal(approved.result, null);
  const { rows } = await db.owner.query(
    `SELECT ${key} AS issuance_id, current_setting('server_version') AS version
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
        `SELECT a.state, a.result, m.role, m.version-1 AS changes, b.${saved} AS binding,
                (SELECT ${key} FROM demo_permissions WHERE ${scope}) AS issuance,
                (SELECT count(*)::int FROM demo_outbox WHERE tenant_id=$1 AND action_id=$5) AS outbox,
                (SELECT jsonb_build_object('memberId', member_id, 'role', role)
                   FROM demo_outbox WHERE tenant_id=$1 AND action_id=$5) AS payload,
                (SELECT count(*)::int FROM nestarc_action_events
                  WHERE tenant_id=$1 AND action_id=$5 AND state='executed') AS executions,
                (SELECT performed_by FROM nestarc_action_events
                  WHERE tenant_id=$1 AND action_id=$5 AND state='executed') AS executor
           FROM nestarc_actions a
           JOIN ${bindings} b USING (tenant_id, action_id)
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
        payload: n ? input : null,
        executions: n,
        executor: n ? actor.agentId : null,
      },
    ]);
    return rows[0];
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

  return { db, execute, original, check, replay, approved, service, actionId };
}

// Attach rejection handlers as soon as each operation starts. If observing
// a wait fails, release the gate before draining workers and closing pools.
export async function withGate(db, run) {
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
    return await run(gate, rows[0].pid, start);
  } finally {
    try {
      if (gate.getTransactionStatus() !== 'I') await gate.query('ROLLBACK');
    } finally {
      gate.release(gate.getTransactionStatus() !== 'I');
      await Promise.all(pending);
    }
  }
}
