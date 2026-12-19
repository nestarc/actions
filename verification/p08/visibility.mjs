import { isDeepStrictEqual } from 'node:util';
import { entries, onArchive, publish, snapshot } from './durable-archive.mjs';
import { ordered } from './journal.mjs';

export const stream = 'member-history';

// The worker owns the raw tables. The read service gets only the projection
// below. Freeze the exact archived values so later raw writes cannot leak.
export async function installVisibility(pool) {
  await pool.query(`
    CREATE TABLE publication (
      tenant_id text NOT NULL, action_id text NOT NULL, message_id text NOT NULL,
      state text NOT NULL CHECK (state IN ('PENDING','PREPARED','CONFIRMED')),
      seq integer UNIQUE CHECK (seq>0), member_id text, role text,
      PRIMARY KEY (tenant_id,action_id),
      CHECK (CASE WHEN state='CONFIRMED'
        THEN seq IS NOT NULL AND member_id IS NOT NULL AND role IS NOT NULL
        ELSE seq IS NULL AND member_id IS NULL AND role IS NULL END)
    );

    CREATE FUNCTION track_publication() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='INSERT' THEN
        INSERT INTO publication (tenant_id,action_id,message_id,state)
        VALUES (NEW.scope_id,NEW.payload->>'actionId',NEW.message_id,'PENDING')
        ON CONFLICT (tenant_id,action_id) DO NOTHING;
      ELSIF NEW.status='COMPLETED' THEN
        UPDATE publication SET state='PREPARED'
         WHERE tenant_id=NEW.scope_id AND action_id=NEW.payload->>'actionId'
           AND message_id=NEW.message_id AND state='PENDING';
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER track_publication AFTER INSERT OR UPDATE OF status ON nestarc_inbox
      FOR EACH ROW EXECUTE FUNCTION track_publication();

    -- On a fresh restore, the verified Inbox rows already exist. Keep them
    -- private until the independent archive has been checked again.
    INSERT INTO publication (tenant_id,action_id,message_id,state)
      SELECT tenant_id,action_id,message_id,'PREPARED' FROM member_history;
    CREATE VIEW visible_history WITH (security_barrier=true) AS
      SELECT tenant_id,action_id,member_id,role,state FROM publication WHERE state='CONFIRMED';
  `);
}

// With an empty base and one append per key, the journal must reproduce all
// three table hashes. A raw edit must not invalidate an earlier recovery point
// by advancing B with hashes that replay cannot reproduce.
async function checkedEvents(db, { target, rows }) {
  const events = ordered(target, rows);
  if (events.some((e) => e.op !== 'apply')) throw new Error('Expected append-only effects');
  const hashRows = (key) =>
    `encode(sha256(convert_to(coalesce(jsonb_agg(ev->'${key}' ORDER BY ev->'${key}')::text,'[]'),'UTF8')),'hex')`;
  const {
    rows: [hashes],
  } = await db.query(
    `
    SELECT ${hashRows('history')} AS member_history,
           ${hashRows('receipt')} AS effect_receipts,
           ${hashRows('inbox')} AS nestarc_inbox
      FROM jsonb_array_elements($1::jsonb) AS items(ev)
  `,
    [JSON.stringify(events)],
  );
  if (!isDeepStrictEqual(hashes, target.hashes)) throw new Error('Unjournaled receiver change');
  return events;
}

export async function archiveCompleted(pool, base, commit) {
  const point = await snapshot(pool, base, { completedOnly: true });
  await checkedEvents(pool, point);
  return publish(stream, point, commit);
}

// Read the committed prefix from B in a new session. A local stream head or a
// command sent on a disconnected socket cannot authorize visibility.
async function durablePrefix(base) {
  return onArchive(async (db) => {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {
      rows: [point],
    } = await db.query(
      "SELECT target, encode(sha256(archive),'hex') AS digest FROM recovery_points WHERE stream=$1",
      [stream],
    );
    if (!point || point.digest !== base.digest || !isDeepStrictEqual(point.target.base, base))
      throw new Error('Unknown recovery base');
    const events = await checkedEvents(db, {
      target: point.target,
      rows: await entries(db, stream),
    });
    await db.query('COMMIT');
    return events;
  });
}

// The hooks allow the tests to stop exactly before a local transaction or
// exactly before its commit. Only the verified prefix is eligible for release.
export async function confirm(pool, base, { afterRead, commit } = {}) {
  const events = await durablePrefix(base);
  if (afterRead) await afterRead(events.length);
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rowCount } = await db.query(
      `
      UPDATE publication p
         SET state='CONFIRMED',seq=q.n,
             member_id=q.ev->'history'->>'member_id',role=q.ev->'history'->>'role'
        FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY q(ev,n)
        JOIN member_history h ON to_jsonb(h)=q.ev->'history'
        JOIN effect_receipts r ON to_jsonb(r)=q.ev->'receipt'
        JOIN nestarc_inbox i ON to_jsonb(i)=q.ev->'inbox'
       WHERE p.state='PREPARED' AND p.tenant_id=h.tenant_id AND p.action_id=h.action_id
         AND p.message_id=h.message_id AND i.id=h.inbox_id AND i.status='COMPLETED'
         AND r.tenant_id=h.tenant_id AND r.action_id=h.action_id`,
      [JSON.stringify(events)],
    );
    const { rows } = await db.query(
      `SELECT tenant_id,action_id,member_id,role,message_id
      FROM publication WHERE state='CONFIRMED' AND seq <= $1 ORDER BY seq`,
      [events.length],
    );
    const expected = events.map(({ history: { inbox_id, ...row } }) => row);
    if (!isDeepStrictEqual(rows, expected)) throw new Error('Publication differs from the archive');
    if (commit) await commit(db);
    else await db.query('COMMIT');
    return rowCount;
  } finally {
    db.release(db.getTransactionStatus() !== 'I');
  }
}
