import assert from 'node:assert/strict';
import { ActionError } from '@nestarc/actions';
import { checkAuthority } from '../../examples/role-change.cjs';
import { actor, input, reviewer } from '../../tests/postgres/fixture.cjs';
import { reissue, setup, waitForBlock, withdraw, withGate } from './postgres-helpers.mjs';

// The driver takes command names only. It cannot see AnTT's expected samples.
export async function postgresDriver(t, policy = 'issuance') {
  const example = policy === 'example';
  const { db, service, original, approved, check, actionId } = await setup(t, example);
  const worker = policy === 'legacy' ? db.build({ authorize: checkAuthority }) : service;
  const execute = () => worker.execute(actor, actionId);
  const issued = new Set([original]);
  let live = original;
  let receipt = approved;
  let samples;

  // Read the committed ledger, binding, permission, role, Outbox and event
  // from a different session. Uncommitted effects must remain invisible.
  async function record(event, reply, held = false) {
    const { state, issuance, binding } = await check(live, receipt);
    if (held) assert.equal(state, 'approved');
    const phase = held ? 'held' : state === 'executed' ? 'done' : 'ready';
    const grant = issuance === binding ? 'original' : issuance === null ? 'absent' : 'replaced';
    samples.push({ event, reply, phase, grant });
  }

  async function outcome(execution, event) {
    let result;
    try {
      result = await execution;
    } catch (error) {
      if (error instanceof ActionError && error.code === 'FORBIDDEN')
        return record(event, 'forbidden');
      if (error instanceof ActionError && error.code === 'STALE_PLAN')
        return record(event, 'stale');
      if (error.code === '23514' && error.constraint === 'fail_execution')
        return record(event, 'rolledBack');
      throw error;
    }
    const replay = receipt.state === 'executed';
    assert.equal(result.actionId, actionId);
    assert.equal(result.state, 'executed');
    assert.deepEqual(result.result, input);
    if (replay) assert.deepEqual(result, receipt);
    receipt = result;
    assert.deepEqual(await worker.get(actor, actionId), receipt);
    await record(event, replay ? 'replay' : 'committed');
  }

  async function commitChange(gate, next) {
    if (next !== null) {
      assert.ok(!issued.has(next), 'Reused issuance ID');
      issued.add(next);
    }
    assert.equal((await gate.query('COMMIT')).command, 'COMMIT');
    live = next;
    await record(next === null ? 'change absent' : 'change replaced', 'changed');
  }

  // An old-row lookup must already be blocked by the permission DELETE.
  // For replaceBefore, block the preceding delegation check instead.
  async function change(op) {
    await withGate(db, async (gate, pid, start) => {
      let pending;
      if (op === 'replaceBefore') {
        await gate.query(
          'SELECT 1 FROM demo_grants WHERE tenant_id=$1 AND grant_id=$2 FOR UPDATE',
          [actor.tenantId, actor.grantId],
        );
        pending = start(execute());
        await waitForBlock(t, db, pid, 'execute');
        await record('pause', 'idle');
      }
      if (live !== null) await withdraw(gate, live, example);
      const next =
        op === 'withdraw' || op === 'deleteFirst' ? null : await reissue(gate, original, example);
      if (op === 'deleteFirst' || op === 'replaceFirst') {
        pending = start(execute());
        await waitForBlock(t, db, pid, 'execute');
        await check(live, receipt);
      }
      await commitChange(gate, next);
      if (pending)
        await outcome(pending, op === 'replaceBefore' ? 'lookup current' : 'lookup oldRow');
    });
  }

  async function write({ fail = false, undo = false, competing } = {}) {
    if (fail) {
      await db.owner.query(
        "ALTER TABLE nestarc_action_events ADD CONSTRAINT fail_execution CHECK (state <> 'executed')",
      );
    }
    // The worker can wait on either gate. Drain it only after releasing both,
    // including when the first blocking observation fails.
    await withGate(db, async (permission, changer, startWorker) => {
      await withGate(db, async (ledger, gate, startDelete) => {
        await ledger.query('LOCK TABLE nestarc_action_events IN SHARE MODE');
        if (undo) await withdraw(permission, live, example);
        const execution = startWorker(execute());
        let waiting;
        if (undo) {
          waiting = await waitForBlock(t, db, changer, 'execute');
          await record('pause', 'idle');
          await permission.query('ROLLBACK');
        }
        // The final event INSERT proves the worker passed authorization.
        // Also probe the specific approver row while the worker is paused.
        const pid = await waitForBlock(t, db, gate, 'execute', waiting, 'nestarc_action_events');
        await assert.rejects(
          db.owner.query(
            `SELECT 1 FROM demo_permissions WHERE tenant_id=$1 AND subject_type='approver'
             AND subject_id=$2 AND permission='members.approveRole' FOR UPDATE NOWAIT`,
            [actor.tenantId, reviewer.approverId],
          ),
          { code: '55P03' },
        );
        await record('lookup current', 'acquired', true);
        let deleting;
        if (competing) {
          deleting = startDelete(withdraw(permission, live, example));
          await waitForBlock(t, db, pid, 'withdraw', changer);
          await record('change ' + competing, 'waiting', true);
        }
        await ledger.query('COMMIT');
        await outcome(execution, fail ? 'abort' : 'finish');
        // The queued DELETE is still in an open transaction at the snapshot
        // above. Commit it only after checking the worker's outcome.
        if (deleting) {
          await deleting;
          const next =
            competing === 'replaced' ? await reissue(permission, original, example) : null;
          await commitChange(permission, next);
        }
      });
    });
    if (fail)
      await db.owner.query('ALTER TABLE nestarc_action_events DROP CONSTRAINT fail_execution');
  }

  const operations = {
    execute: () =>
      receipt.state === 'approved' && live === original
        ? write()
        : outcome(execute(), 'lookup current'),
    failWrite: () => write({ fail: true }),
    withdraw: () => change('withdraw'),
    replace: () => change('replace'),
    deleteFirst: () => change('deleteFirst'),
    replaceFirst: () => change('replaceFirst'),
    undoDelete: () => write({ undo: true }),
    replaceBefore: () => change('replaceBefore'),
    workerDelete: () => write({ competing: 'absent' }),
    workerDeleteFail: () => write({ competing: 'absent', fail: true }),
    workerReplace: () => write({ competing: 'replaced' }),
    workerReplaceFail: () => write({ competing: 'replaced', fail: true }),
  };

  await check(live, receipt);
  return async (op) => {
    assert.ok(Object.hasOwn(operations, op), 'Unknown command ' + op);
    samples = [];
    await operations[op]();
    return samples;
  };
}
