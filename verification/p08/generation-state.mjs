import { installTables } from './revision-state.mjs';

// The stable member row is also the lock for retirement and re-creation.
// Keep past grant bindings so an old UUID cannot be issued a second time.
export async function installGenerations(pool) {
  await installTables(pool);
  await pool.query(`
    ALTER TABLE member_state ADD generation_id uuid NOT NULL,
      ADD previous_generation_id uuid, ADD grant_id uuid NOT NULL;
    ALTER TABLE publication ADD generation_id uuid NOT NULL,
      ADD previous_generation_id uuid, ADD grant_id uuid NOT NULL;
    CREATE OR REPLACE VIEW visible_history WITH (security_barrier=true) AS
      SELECT tenant_id,member_id,version,action_id,role,'CONFIRMED'::text AS state,generation_id
        FROM publication WHERE tenant_id='tenant-a' AND role IS NOT NULL;

    CREATE TABLE issued_grants (
      generation_id uuid PRIMARY KEY, grant_id uuid UNIQUE NOT NULL,
      tenant_id text NOT NULL, member_id text NOT NULL, previous_generation_id uuid
    );
    CREATE TABLE authorized_writes (
      tenant_id text, member_id text, generation_id uuid, grant_id uuid
    );

    CREATE FUNCTION apply_revision(body jsonb) RETURNS text LANGUAGE plpgsql AS $$
    DECLARE incoming member_state; prior member_state;
    BEGIN
      incoming := jsonb_populate_record(NULL::member_state,body);
      IF to_jsonb(incoming) IS DISTINCT FROM body OR incoming.generation_id IS NULL
        OR incoming.grant_id IS NULL OR incoming.version IS NULL OR incoming.version<1
        THEN RETURN 'invalid'; END IF;

      SELECT * INTO prior FROM member_state
        WHERE tenant_id=incoming.tenant_id AND member_id=incoming.member_id FOR UPDATE;
      IF NOT FOUND OR incoming.generation_id <> prior.generation_id THEN
        IF prior.role IS NOT NULL OR incoming.previous_generation_id IS DISTINCT FROM prior.generation_id
          OR incoming.version<>1 OR incoming.role IS DISTINCT FROM 'member'
          THEN RETURN 'generation'; END IF;
        INSERT INTO issued_grants VALUES (incoming.generation_id,incoming.grant_id,
          incoming.tenant_id,incoming.member_id,incoming.previous_generation_id)
          ON CONFLICT DO NOTHING;
        IF NOT FOUND THEN RETURN 'reused'; END IF;
        IF prior.generation_id IS NULL THEN
          INSERT INTO member_state SELECT incoming.*;
          RETURN 'applied';
        END IF;
      ELSE
        IF incoming.grant_id<>prior.grant_id OR
          incoming.previous_generation_id IS DISTINCT FROM prior.previous_generation_id
          THEN RETURN 'binding'; END IF;
        IF incoming.version<prior.version THEN RETURN 'stale'; END IF;
        IF incoming.version=prior.version THEN
          IF incoming IS NOT DISTINCT FROM prior THEN RETURN 'duplicate'; END IF;
          RETURN 'conflict';
        END IF;
        IF prior.role IS NULL THEN RETURN 'retired'; END IF;
        IF incoming.version<>prior.version+1 THEN RETURN 'gap'; END IF;
      END IF;

      UPDATE member_state SET generation_id=incoming.generation_id,
        previous_generation_id=incoming.previous_generation_id, grant_id=incoming.grant_id,
        version=incoming.version,action_id=incoming.action_id,role=incoming.role
        WHERE tenant_id=incoming.tenant_id AND member_id=incoming.member_id;
      RETURN 'applied';
    END $$;
    REVOKE EXECUTE ON FUNCTION apply_revision(jsonb) FROM PUBLIC;
  `);
}

// The authenticated grant is supplied independently of the current row.
// Require live authority in both private and published state. The insert is
// a test witness for the guarded operation and is never used for recovery.
export async function attemptWrite(pool, claim) {
  const { rows } = await pool.query(
    `
    WITH permitted AS (
      SELECT g.tenant_id,g.member_id,g.generation_id,g.grant_id
        FROM issued_grants g
        JOIN member_state m USING (tenant_id,member_id,generation_id,grant_id)
        JOIN publication p USING (tenant_id,member_id,generation_id,grant_id)
       WHERE g.tenant_id=$1 AND g.member_id=$2 AND g.grant_id=$3 AND g.generation_id=$4
         AND m.role='admin' AND p.role='admin'
       FOR SHARE OF m,p
    )
    INSERT INTO authorized_writes SELECT * FROM permitted RETURNING generation_id`,
    [claim.tenant_id, claim.member_id, claim.grant_id, claim.generation_id],
  );
  return rows.map((row) => row.generation_id);
}
