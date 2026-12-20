import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { actor, fixture, name, reviewer } from '../../tests/postgres/fixture.cjs';
import { installCandidate } from './candidate.mjs';
import { envelope, installOutbox } from './delivery.mjs';

export async function revisionSender(t, ids) {
  const db = await fixture(t);
  const actions = await installCandidate(db, 'issuance');
  const poll = await installOutbox(db);
  const { tenantId, principalId, agentId } = actor;
  const versions = new Map(ids.map((id) => [id, 0]));
  await db.owner.query(
    `WITH members AS (
       INSERT INTO demo_members (tenant_id, member_id, role)
       SELECT $1, unnest($2::text[]), 'member' RETURNING tenant_id, member_id
     )
     INSERT INTO demo_grants (tenant_id, grant_id, principal_id, agent_id, member_id, action_name, expires_at)
     SELECT tenant_id, member_id, $3, $4, member_id, $5, clock_timestamp() + interval '1 hour'
       FROM members`,
    [tenantId, ids, principalId, agentId, name],
  );
  // The example starts at version 1. The first approved change emits revision 1.
  await db.owner.query(`
    CREATE OR REPLACE FUNCTION stage_delivery() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    DECLARE revision integer;
    BEGIN
      SELECT version - 1 INTO STRICT revision FROM demo_members
       WHERE tenant_id=NEW.tenant_id AND member_id=NEW.member_id AND role=NEW.role;
      INSERT INTO outbox_events (tenant_id, event_type, max_retries, payload)
      VALUES (NEW.tenant_id, 'member.state.changed', 5, jsonb_build_object(
        'actionId', NEW.action_id, 'memberId', NEW.member_id, 'version', revision, 'role', NEW.role));
      RETURN NEW;
    END $$`);

  // A host-side deletion removes the grant and member and emits the next
  // revision in one statement. The example Actions handler changes roles only.
  async function retire(memberId) {
    const actionId = randomUUID();
    const result = await db.owner.query(
      `WITH revoked AS (
         DELETE FROM demo_grants WHERE tenant_id=$1 AND member_id=$2 RETURNING tenant_id, member_id
       ), removed AS (
         DELETE FROM demo_members m USING revoked g
          WHERE m.tenant_id=g.tenant_id AND m.member_id=g.member_id
          RETURNING m.tenant_id, m.member_id, m.version
       )
       INSERT INTO outbox_events (tenant_id, event_type, max_retries, payload)
       SELECT tenant_id, 'member.state.changed', 5, jsonb_build_object(
         'actionId', $3::text, 'memberId', member_id, 'version', version, 'role', NULL::text)
       FROM removed`,
      [tenantId, memberId, actionId],
    );
    assert.equal(result.rowCount, 1);
    return actionId;
  }

  async function change(memberId, role) {
    const caller = { ...actor, grantId: memberId };
    const input = { memberId, role };
    const { actionId } = await actions.propose(caller, name, randomUUID(), input);
    assert.equal((await actions.decide(reviewer, actionId, 'approve')).state, 'approved');
    const result = await actions.execute(caller, actionId);
    assert.equal(result.state, 'executed');
    assert.deepEqual(result.result, input);
    return actionId;
  }

  // Produce sequentially. The receiver controls reordering and concurrency.
  return async function emit(memberId, role) {
    assert.ok(versions.has(memberId));
    const version = versions.get(memberId) + 1;
    const actionId = role === null ? await retire(memberId) : await change(memberId, role);
    const records = [];
    await poll(async (record) => {
      records.push(record);
    });
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record.tenantId, tenantId);
    assert.equal(record.eventType, 'member.state.changed');
    assert.deepEqual(record.payload, { actionId, memberId, version, role });
    if (role === null) versions.delete(memberId);
    else versions.set(memberId, version);
    return { ...envelope(record), consumer: 'member-state.v1' };
  };
}
