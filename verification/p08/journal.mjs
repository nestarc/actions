import { createHash } from 'node:crypto';
import { isolatedPool } from './delivery.mjs';
import { historyEffect } from './effects.mjs';
import { contents } from './restore.mjs';

// Start a new stream at the quiescent backup boundary. A transactional counter
// orders committed changes and does not consume a position on rollback.
export async function capture(pool) {
  await pool.query(`
    CREATE TABLE stream_head (position integer NOT NULL);
    INSERT INTO stream_head VALUES (0);
    CREATE TABLE changes (seq integer PRIMARY KEY, event jsonb NOT NULL);

    CREATE FUNCTION capture_change() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE body jsonb;
    BEGIN
      IF TG_OP='DELETE' THEN
        SELECT jsonb_build_object('op','retire','receipt',to_jsonb(r)) INTO STRICT body
          FROM effect_receipts r
         WHERE r.tenant_id=OLD.tenant_id AND r.action_id=OLD.action_id
           AND r.effect_type='${historyEffect}';
      ELSE
        -- A replacement message ID can complete without a new history row.
        SELECT jsonb_build_object('op',CASE WHEN h.inbox_id IS NULL THEN 'copy' ELSE 'apply' END,
                 'receipt',to_jsonb(r),'history',to_jsonb(h),'inbox',to_jsonb(NEW)) INTO STRICT body
          FROM effect_receipts r LEFT JOIN member_history h
            ON h.inbox_id=NEW.id AND h.tenant_id=r.tenant_id AND h.action_id=r.action_id
         WHERE r.tenant_id=NEW.scope_id AND r.action_id=NEW.payload->>'actionId'
           AND r.effect_type='${historyEffect}';
      END IF;
      WITH head AS (UPDATE stream_head SET position=position+1 RETURNING position)
      INSERT INTO changes SELECT position, body FROM head;
      RETURN NULL;
    END $$;

    CREATE TRIGGER capture_completion AFTER UPDATE OF status ON nestarc_inbox
      FOR EACH ROW WHEN (NEW.status='COMPLETED' AND OLD.status<>'COMPLETED')
      EXECUTE FUNCTION capture_change();
    CREATE TRIGGER capture_retirement AFTER DELETE ON member_history
      FOR EACH ROW EXECUTE FUNCTION capture_change();
  `);
}

// Keep JSONB as PostgreSQL text across the archive boundary, including
// timestamps with microseconds. Only this independent database survives loss.
export async function journal(t) {
  const { pool } = await isolatedPool(t, 'p08_journal_');
  await pool.query('CREATE TABLE journal (seq integer PRIMARY KEY, body text NOT NULL)');
  return {
    async copy(source) {
      const { rows } = await source.query(
        'SELECT seq, event::text AS body FROM changes ORDER BY seq',
      );
      await pool.query(
        `INSERT INTO journal SELECT * FROM jsonb_to_recordset($1) AS e(seq integer, body text)
         ON CONFLICT (seq) DO NOTHING`,
        [JSON.stringify(rows)],
      );
    },
    async read() {
      return (await pool.query('SELECT seq, body FROM journal ORDER BY seq')).rows;
    },
  };
}

export function digest(base, rows) {
  const entries = rows.map(({ seq, body }) => [seq, body]);
  return createHash('sha256')
    .update(JSON.stringify([base.digest, entries]))
    .digest('hex');
}

// Pin the end from the original, quiescent receiver, independently of what
// reached the journal. No target rows or post-incident backup are retained here.
export async function seal(pool, base) {
  const [head, stream, hashes] = await Promise.all([
    pool.query('SELECT position FROM stream_head'),
    pool.query('SELECT seq, event::text AS body FROM changes ORDER BY seq'),
    contents(pool),
  ]);
  return { base, end: head.rows[0].position, digest: digest(base, stream.rows), hashes };
}

export function ordered(target, copies) {
  const unique = new Map();
  for (const { seq, body } of copies) {
    if (!Number.isInteger(seq) || seq < 1 || seq > target.end) throw new Error('Invalid position');
    if (unique.has(seq) && unique.get(seq) !== body) throw new Error('Conflicting copies');
    unique.set(seq, body);
  }
  if (unique.size !== target.end) throw new Error('Incomplete journal');
  const rows = Array.from(unique, ([seq, body]) => ({ seq, body })).sort((a, b) => a.seq - b.seq);
  if (digest(target.base, rows) !== target.digest) throw new Error('Journal digest mismatch');
  return rows.map(({ body }) => JSON.parse(body));
}
