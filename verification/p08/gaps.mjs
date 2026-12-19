import { isDeepStrictEqual } from 'node:util';
import { onArchive } from './durable-archive.mjs';
import { protocol } from './generation-archive.mjs';
import { retry } from './generation-probes.mjs';
import { digest, ordered } from './journal.mjs';
import { deliver } from './revision-inbox.mjs';
import { transaction } from './revision-state.mjs';

// This authenticated Outbox export is independent of both transport delivery
// and receiver acknowledgement. Bind even the last missing event to the seal.
export async function startExport(base) {
  await onArchive(async (db) => {
    await db.query(`CREATE TABLE producer_log (seq int PRIMARY KEY, body text NOT NULL);
      CREATE TABLE producer_seal (singleton boolean PRIMARY KEY CHECK(singleton), target jsonb NOT NULL)`);
    await db.query('INSERT INTO producer_seal VALUES (true,$1)', [
      { base: base.manifest, end: 0, digest: digest(base.manifest, []) },
    ]);
  });
}

async function checked(db, base, lock = false) {
  const {
    rows: [seal],
  } = await db.query('SELECT target FROM producer_seal' + (lock ? ' FOR UPDATE' : ''));
  if (!seal || !isDeepStrictEqual(seal.target.base, base.manifest))
    throw new Error('Missing or foreign seal');
  const { rows } = await db.query('SELECT seq,body FROM producer_log ORDER BY seq');
  const messages = ordered(seal.target, rows);
  return { messages, rows };
}

export function extend(base, messages) {
  return onArchive(async (db) => {
    await db.query('BEGIN');
    const { rows } = await checked(db, base, true);
    for (const message of messages) {
      const row = { seq: rows.length + 1, body: JSON.stringify(message) };
      await db.query('INSERT INTO producer_log VALUES ($1,$2)', [row.seq, row.body]);
      rows.push(row);
    }
    await db.query('UPDATE producer_seal SET target=$1', [
      { base: base.manifest, end: rows.length, digest: digest(base.manifest, rows) },
    ]);
    await db.query('COMMIT');
  });
}

export function exported(base) {
  return onArchive(async (db) => {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { messages } = await checked(db, base);
    await db.query('COMMIT');
    return messages;
  });
}

function verifyPrefix(point, messages) {
  if (point.target.end > messages.length) throw new Error('Producer behind receiver');
  for (const { seq, body } of point.rows) {
    const { scope, payload: p } = messages[seq - 1];
    const expected = {
      tenant_id: scope.id,
      member_id: p.memberId,
      version: p.version,
      action_id: p.actionId,
      role: p.role,
      generation_id: p.generationId,
      previous_generation_id: p.previousGenerationId,
      grant_id: p.grantId,
    };
    if (!isDeepStrictEqual(JSON.parse(body), expected))
      throw new Error('Receiver diverged at ' + seq);
  }
  return point.target.end;
}

// Install outside the backup. A restored admin may have been retired in
// the undelivered suffix. Even a committed local publication stays private.
export async function closeForRecovery(pool) {
  await pool.query(`
    CREATE TABLE recovery_gate(singleton boolean PRIMARY KEY CHECK(singleton), ready boolean NOT NULL);
    INSERT INTO recovery_gate VALUES (true,false);
    CREATE OR REPLACE VIEW visible_history WITH (security_barrier=true) AS
      SELECT tenant_id,member_id,version,action_id,role,'CONFIRMED'::text AS state,generation_id
        FROM publication WHERE tenant_id='tenant-a' AND role IS NOT NULL
        AND EXISTS (SELECT FROM recovery_gate WHERE ready);
    CREATE FUNCTION gate_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT FROM recovery_gate WHERE ready) THEN RETURN NEW; END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER gate_write BEFORE INSERT ON authorized_writes
      FOR EACH ROW EXECUTE FUNCTION gate_write();
  `);
}

// One periodic sweep per stream. Only scheduling lives under this lock.
// Each successful Inbox handler commits its own durable progress. A failed
// sweep leaves the last confirmed publication intact and is safe to repeat.
export function reconcile(source, base, { afterApply, recovering = false } = {}) {
  const { pool } = source;
  return transaction(pool, async (gate) => {
    await gate.query("SELECT pg_advisory_xact_lock(hashtext('member-generations'))");
    const messages = await exported(base);
    const start = verifyPrefix(await protocol.snapshot(pool, base), messages);
    for (let i = start; i < messages.length; i++) {
      // Earlier out-of-order attempts can have COMPLETED transport receipts.
      // Only the business journal tells us whether the event was applied.
      const outcome = await deliver(source, retry(messages[i]));
      if (!['applied', 'duplicate'].includes(outcome))
        throw new Error('Repair stopped at ' + (i + 1) + ' with ' + outcome);
      await afterApply?.(i + 1);
    }
    const point = await protocol.snapshot(pool, base);
    const end = verifyPrefix(point, messages);
    if (end !== messages.length) throw new Error('Repair incomplete');
    await protocol.replicate(point);
    await protocol.decide(point.target);
    const publication = await protocol.expose(pool);
    if (recovering) {
      const opened = await gate.query(
        `UPDATE recovery_gate SET ready=true WHERE EXISTS
        (SELECT FROM published_head WHERE position=$1 AND digest=$2)`,
        [end, point.target.digest],
      );
      if (opened.rowCount !== 1) throw new Error('Unverified publication');
    }
    return { start, end, publication };
  });
}
