import assert from 'node:assert/strict';
import { actor, fixture, name, reviewer } from '../../tests/postgres/fixture.cjs';
import { installCandidate } from './candidate.mjs';
import { envelope, installOutbox, route } from './delivery.mjs';

export async function batchSender(t) {
  const db = await fixture(t);
  const service = await installCandidate(db, 'issuance');
  const poll = await installOutbox(db);
  const actions = new Set();
  const sent = new Map();

  async function send(count, publish) {
    // Give each requested role change its own member, grant and business key.
    const start = actions.size + 1;
    await db.owner.query(
      `WITH members AS (
         INSERT INTO demo_members (tenant_id, member_id, role)
         SELECT $1, 'batch-' || n, 'member' FROM generate_series($2::int, $3::int) AS n
         RETURNING tenant_id, member_id
       )
       INSERT INTO demo_grants (tenant_id, grant_id, principal_id, agent_id, member_id, action_name, expires_at)
       SELECT tenant_id, member_id, $4, $5, member_id, $6, clock_timestamp() + interval '1 hour'
         FROM members`,
      [actor.tenantId, start, start + count - 1, actor.principalId, actor.agentId, name],
    );
    const pending = new Map();
    for (let n = start; n < start + count; n++) {
      const memberId = 'batch-' + n;
      const caller = { ...actor, grantId: memberId };
      const input = { memberId, role: 'admin' };
      const { actionId } = await service.propose(caller, name, memberId, input);
      assert.equal((await service.decide(reviewer, actionId, 'approve')).state, 'approved');
      const receipt = await service.execute(caller, actionId);
      assert.equal(receipt.state, 'executed');
      assert.deepEqual(receipt.result, input);
      assert.ok(!actions.has(actionId));
      actions.add(actionId);
      pending.set(actionId, { actionId, ...input });
    }

    // Outbox handles publisher exceptions internally. Surface the original failure as well.
    let failure;
    await poll(async (record) => {
      try {
        const { actionId } = record.payload;
        assert.equal(record.tenantId, actor.tenantId);
        assert.equal(record.eventType, route.eventType);
        assert.deepEqual(record.payload, pending.get(actionId));
        assert.ok(!sent.has(record.id));
        await publish(envelope(record));
        sent.set(record.id, pending.get(actionId));
        pending.delete(actionId);
      } catch (error) {
        failure ??= error;
        throw error;
      }
    }, count);
    if (failure) throw failure;
    assert.equal(pending.size, 0);
    assert.equal(sent.size, actions.size);
  }

  async function check() {
    let extra = 0;
    await poll(() => extra++);
    assert.equal(extra, 0);
    const { rows } = await db.owner.query(`
      SELECT id, payload, status='SENT' AND processed_at IS NOT NULL
             AND retry_count=0 AND last_error IS NULL AS sent FROM outbox_events`);
    assert.ok(rows.every((row) => row.sent));
    assert.deepEqual(new Map(rows.map(({ id, payload }) => [id, payload])), sent);
    const executions = await db.store.transaction(actor.tenantId, true, ({ tx }) =>
      tx.query(`
        SELECT e.action_id FROM nestarc_action_events e
          JOIN demo_outbox d USING (tenant_id, action_id)
          JOIN demo_members m USING (tenant_id, member_id)
         WHERE e.state='executed' AND m.version=2 AND m.role=d.role`),
    );
    assert.equal(executions.rows.length, actions.size);
    assert.deepEqual(new Set(executions.rows.map((row) => row.action_id)), actions);
    t.diagnostic(`executed=${actions.size}, SENT=${sent.size}, subsequent poll published=${extra}`);
  }

  return { send, check };
}
