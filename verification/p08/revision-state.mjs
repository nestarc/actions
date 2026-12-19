import { isDeepStrictEqual } from 'node:util';

export async function installTables(pool) {
  await pool.query(`
    CREATE TABLE member_state (
      tenant_id text NOT NULL, member_id text NOT NULL, version integer NOT NULL CHECK (version > 0),
      action_id uuid NOT NULL, role text CHECK (role IN ('admin','member')),
      PRIMARY KEY (tenant_id, member_id)
    );
    CREATE TABLE publication (LIKE member_state INCLUDING ALL);
    CREATE TABLE stream_head (position integer NOT NULL);
    CREATE TABLE changes (seq integer PRIMARY KEY, event jsonb NOT NULL);
    CREATE TABLE published_head (position integer NOT NULL, digest text);
    INSERT INTO published_head VALUES (-1, NULL);
    CREATE VIEW visible_history WITH (security_barrier=true) AS
      SELECT *, 'CONFIRMED'::text AS state FROM publication
      WHERE tenant_id='tenant-a' AND role IS NOT NULL;
  `);
}

// One lifetime for each (tenant, member). A null role is the terminal
// revision. Keeping the row preserves the lock and the version after deletion.
export async function installState(pool) {
  await installTables(pool);
  await pool.query(`
    CREATE FUNCTION apply_revision(body jsonb) RETURNS text LANGUAGE plpgsql AS $$
    DECLARE incoming member_state; prior member_state;
    BEGIN
      incoming := jsonb_populate_record(NULL::member_state,body);
      IF to_jsonb(incoming) <> body OR incoming.version IS NULL OR incoming.version < 1 THEN
        RAISE EXCEPTION 'Invalid revision';
      END IF;
      IF incoming.version=1 AND incoming.role IS NOT NULL THEN
        INSERT INTO member_state SELECT incoming.* ON CONFLICT DO NOTHING;
        IF FOUND THEN RETURN 'applied'; END IF;
      END IF;
      SELECT * INTO prior FROM member_state
        WHERE tenant_id=incoming.tenant_id AND member_id=incoming.member_id FOR UPDATE;
      IF NOT FOUND THEN RETURN 'gap'; END IF;
      IF incoming.version < prior.version THEN RETURN 'stale'; END IF;
      IF incoming.version = prior.version THEN
        IF incoming IS NOT DISTINCT FROM prior THEN RETURN 'duplicate'; END IF;
        RETURN 'conflict';
      END IF;
      IF prior.role IS NULL THEN RETURN 'retired'; END IF;
      IF incoming.version <> prior.version+1 THEN RETURN 'gap'; END IF;
      UPDATE member_state SET version=incoming.version, action_id=incoming.action_id, role=incoming.role
        WHERE tenant_id=incoming.tenant_id AND member_id=incoming.member_id;
      RETURN 'applied';
    END $$;
    REVOKE EXECUTE ON FUNCTION apply_revision(jsonb) FROM PUBLIC;
  `);
}

// Start capture at the quiescent baseline or after a verified restoration.
export async function captureRevisions(db, rows = []) {
  await db.query(`
    CREATE FUNCTION log_revision() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      WITH head AS (UPDATE stream_head SET position=position+1 RETURNING position)
        INSERT INTO changes SELECT position, to_jsonb(NEW) FROM head;
      RETURN NULL;
    END $$;
    CREATE TRIGGER log_revision AFTER INSERT OR UPDATE ON member_state
      FOR EACH ROW EXECUTE FUNCTION log_revision();
  `);
  await db.query('INSERT INTO stream_head VALUES ($1)', [rows.length]);
  await db.query(
    'INSERT INTO changes SELECT seq,body::jsonb FROM jsonb_to_recordset($1) AS e(seq integer,body text)',
    [JSON.stringify(rows)],
  );
}

export async function transaction(pool, work, commit = (db) => db.query('COMMIT')) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await commit(db);
    return result;
  } finally {
    db.release(db.getTransactionStatus() !== 'I');
  }
}

export async function current(db, published = false) {
  const table = published ? 'publication' : 'member_state';
  return (await db.query('SELECT * FROM ' + table + ' ORDER BY tenant_id, member_id')).rows;
}

async function updatePublication(db, confirmed) {
  await db.query(
    `
      INSERT INTO publication AS p
        SELECT * FROM jsonb_populate_recordset(NULL::publication,$1)
      ON CONFLICT (tenant_id,member_id) DO UPDATE
        SET version=excluded.version, action_id=excluded.action_id, role=excluded.role
        WHERE p.role IS NOT NULL AND p.version < excluded.version`,
    [JSON.stringify(confirmed)],
  );
}

// Only a validated decision from B enters this function. Check the position
// while holding the publication lock, including when resuming a delayed reader.
export async function project(db, { decision, confirmed }, write = updatePublication) {
  const {
    rows: [prior],
  } = await db.query('SELECT * FROM published_head FOR UPDATE');
  if (prior.position > decision.end) return 'stale';
  if (prior.position === decision.end && prior.digest !== decision.digest)
    throw new Error('Conflicting publication');
  if (prior.position < decision.end) {
    await write(db, confirmed);
    await db.query('UPDATE published_head SET position=$1,digest=$2', [
      decision.end,
      decision.digest,
    ]);
  }
  if (!isDeepStrictEqual(await current(db, true), confirmed))
    throw new Error('Publication differs from confirmed revisions');
  return prior.position === decision.end ? 'duplicate' : 'published';
}
