import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { actor, fixture, name, reviewer } from '../../tests/postgres/fixture.cjs';
import { installCandidate } from './candidate.mjs';
import { envelope, installOutbox } from './delivery.mjs';

// The host owns creation and deletion. Actions approves role changes.
// The normal authority query locks the grant and can only see a grant
// for the current lifetime, even if an old row is restored independently.
export async function generationSender(t, memberId, restored) {
  const db = await fixture(t);
  const actions = await installCandidate(db, 'issuance');
  const poll = await installOutbox(db);
  const { tenantId, principalId, agentId } = actor;
  await db.owner.query(`
    ALTER TABLE demo_members ADD COLUMN generation_id uuid NOT NULL DEFAULT gen_random_uuid(),
      ADD COLUMN previous_generation_id uuid, ADD COLUMN grant_id text NOT NULL DEFAULT gen_random_uuid()::text;
    ALTER TABLE demo_grants ADD COLUMN generation_id uuid;
    UPDATE demo_grants g SET generation_id=m.generation_id
      FROM demo_members m WHERE g.tenant_id=m.tenant_id AND g.member_id=m.member_id;
    ALTER TABLE demo_grants ALTER COLUMN generation_id SET NOT NULL;
    ALTER TABLE demo_grants ENABLE ROW LEVEL SECURITY;
    CREATE POLICY live_grant ON demo_grants TO ${db.schema}_app USING (
      tenant_id=current_setting('nestarc.tenant_id',true) AND EXISTS (
        SELECT FROM demo_members m WHERE m.tenant_id=demo_grants.tenant_id
          AND m.member_id=demo_grants.member_id AND m.generation_id=demo_grants.generation_id
          AND m.grant_id=demo_grants.grant_id
      )
    );

    CREATE OR REPLACE FUNCTION stage_delivery() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    DECLARE m demo_members; event_id text;
    BEGIN
      IF TG_TABLE_NAME='demo_outbox' THEN
        SELECT * INTO STRICT m FROM demo_members
         WHERE tenant_id=NEW.tenant_id AND member_id=NEW.member_id AND role=NEW.role;
        event_id := NEW.action_id;
      ELSIF TG_OP='DELETE' THEN
        m := OLD;
        m.version := m.version+1;
        m.role := NULL;
      ELSE
        m := NEW;
      END IF;
      INSERT INTO outbox_events (tenant_id,event_type,max_retries,payload)
      VALUES (m.tenant_id,'member.state.changed',5,jsonb_build_object(
        'actionId',coalesce(event_id,gen_random_uuid()::text),'memberId',m.member_id,
        'generationId',m.generation_id,'previousGenerationId',m.previous_generation_id,
        'grantId',m.grant_id,'version',m.version,'role',m.role));
      RETURN NULL;
    END $$;
  `);

  let previousGenerationId = null;
  let active;
  let version;
  // Rebuild only the current delegation in a fresh host fixture before
  // attaching the emission trigger. No Actions history is reconstructed.
  if (restored) {
    assert.equal(restored.tenant_id, tenantId);
    assert.equal(restored.member_id, memberId);
    assert.equal(restored.role, 'admin');
    await db.owner.query(
      `
      WITH fresh AS (
        INSERT INTO demo_members (tenant_id,member_id,generation_id,previous_generation_id,grant_id,version,role)
        VALUES ($1,$2,$3,$4,$5,$6,'admin') RETURNING *
      )
      INSERT INTO demo_grants (tenant_id,grant_id,principal_id,agent_id,member_id,action_name,expires_at,generation_id)
      SELECT tenant_id,grant_id,$7,$8,member_id,$9,clock_timestamp()+interval '1 hour',generation_id FROM fresh`,
      [
        tenantId,
        memberId,
        restored.generation_id,
        restored.previous_generation_id,
        restored.grant_id,
        restored.version,
        principalId,
        agentId,
        name,
      ],
    );
    active = { generationId: restored.generation_id, grantId: restored.grant_id };
    previousGenerationId = restored.previous_generation_id;
    version = restored.version;
  }
  await db.owner.query(`CREATE TRIGGER stage_lifetime AFTER INSERT OR DELETE ON demo_members
      FOR EACH ROW EXECUTE FUNCTION stage_delivery()`);
  const caller = () => ({ ...actor, grantId: active.grantId });
  async function emit(role, actionId) {
    const records = [];
    await poll(async (record) => {
      records.push(record);
    });
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record.tenantId, tenantId);
    assert.equal(record.eventType, 'member.state.changed');
    assert.match(
      record.payload.actionId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.deepEqual(record.payload, {
      actionId: actionId ?? record.payload.actionId,
      memberId,
      ...active,
      previousGenerationId,
      version,
      role,
    });
    return { ...envelope(record), consumer: 'member-state.v1' };
  }

  async function create() {
    assert.equal(active, undefined);
    const { rows } = await db.owner.query(
      `WITH fresh AS (
         INSERT INTO demo_members (tenant_id,member_id,previous_generation_id,role)
         VALUES ($1,$2,$3,'member') RETURNING *
       )
       INSERT INTO demo_grants (tenant_id,grant_id,principal_id,agent_id,member_id,action_name,expires_at,generation_id)
       SELECT tenant_id,grant_id,$4,$5,member_id,$6,clock_timestamp()+interval '1 hour',generation_id FROM fresh
       RETURNING generation_id AS "generationId",grant_id AS "grantId"`,
      [tenantId, memberId, previousGenerationId, principalId, agentId, name],
    );
    assert.equal(rows.length, 1);
    active = rows[0];
    assert.notEqual(active.generationId, previousGenerationId);
    version = 1;
    return emit('member');
  }

  async function approve(role) {
    const owner = caller();
    const { actionId } = await actions.propose(owner, name, randomUUID(), { memberId, role });
    assert.equal((await actions.decide(reviewer, actionId, 'approve')).state, 'approved');
    return { actor: owner, actionId, generationId: active.generationId };
  }

  async function change(role) {
    const token = await approve(role);
    const result = await actions.execute(token.actor, token.actionId);
    assert.equal(result.state, 'executed');
    assert.deepEqual(result.result, { memberId, role });
    version++;
    return emit(role, token.actionId);
  }

  async function retire() {
    const result = await db.owner.query(
      `WITH revoked AS (
        DELETE FROM demo_grants WHERE tenant_id=$1 AND member_id=$2 AND generation_id=$3
          RETURNING tenant_id,member_id,generation_id
      )
      DELETE FROM demo_members m USING revoked g
        WHERE m.tenant_id=g.tenant_id AND m.member_id=g.member_id AND m.generation_id=g.generation_id`,
      [tenantId, memberId, active.generationId],
    );
    assert.equal(result.rowCount, 1);
    version++;
    const message = await emit(null);
    previousGenerationId = active.generationId;
    active = undefined;
    return message;
  }

  async function assertRevoked(old) {
    assert.notEqual(active.generationId, old.generationId);
    assert.notEqual(active.grantId, old.actor.grantId);
    // Inject an unexpired stale grant so rejection requires the generation
    // policy even when the tenant, member, principal and agent all match.
    await db.owner.query(
      `INSERT INTO demo_grants (tenant_id,grant_id,principal_id,agent_id,member_id,action_name,expires_at,generation_id)
       VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '1 hour',$7)`,
      [tenantId, old.actor.grantId, principalId, agentId, memberId, name, old.generationId],
    );
    try {
      const snapshot = async () =>
        (
          await db.owner.query(
            `SELECT m.*, (SELECT count(*) FROM outbox_events) AS messages,
                 (SELECT count(*) FROM nestarc_actions) AS proposals,
                 (SELECT count(*) FROM nestarc_action_events) AS transitions
           FROM demo_members m WHERE tenant_id=$1 AND member_id=$2`,
            [tenantId, memberId],
          )
        ).rows;
      const before = await snapshot();
      assert.equal(before[0].generation_id, active.generationId);
      await assert.rejects(
        actions.propose(old.actor, name, randomUUID(), { memberId, role: 'admin' }),
        { code: 'FORBIDDEN' },
      );
      const hasApproval = !restored || old.generationId === restored.generation_id;
      await assert.rejects(actions.execute(old.actor, old.actionId), {
        code: hasApproval ? 'FORBIDDEN' : 'NOT_FOUND',
      });
      await assert.rejects(actions.execute(caller(), old.actionId), { code: 'NOT_FOUND' });
      assert.deepEqual(await snapshot(), before);
      t.diagnostic(`reinserted grant denied, prior approval ${hasApproval ? 'blocked' : 'absent'}`);
    } finally {
      await db.owner.query('DELETE FROM demo_grants WHERE tenant_id=$1 AND grant_id=$2', [
        tenantId,
        old.actor.grantId,
      ]);
    }
  }

  return { create, change, retire, approve, assertRevoked };
}
