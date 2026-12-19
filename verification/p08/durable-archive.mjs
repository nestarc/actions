import { isDeepStrictEqual } from 'node:util';
import { Client } from 'pg';
import { digest, ordered } from './journal.mjs';
import { contents } from './restore.mjs';

// The runner supplies B's private loopback URL. Each attempt starts a new session.
export const archiveName = process.env.P08_ARCHIVE_DATABASE;
export async function onArchive(work, admin = false) {
  const url = new URL(process.env.P08_ARCHIVE_URL ?? process.env.ACTIONS_TEST_DATABASE_URL);
  if (
    !/^p08_archive_[a-f0-9]{32}$/.test(archiveName) ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/actions_test' ||
    url.search
  ) {
    throw new Error('Expected the disposable archive server');
  }
  if (!admin) url.pathname = '/' + archiveName;
  const db = new Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  try {
    await db.connect();
    return await work(db);
  } finally {
    await db.end();
  }
}

export async function installArchive(db) {
  await db.query(`
    CREATE TABLE recovery_points (
      stream text PRIMARY KEY, archive bytea NOT NULL, target jsonb NOT NULL
    );
    CREATE TABLE archived_events (
      stream text REFERENCES recovery_points, seq integer CHECK (seq>0), body text NOT NULL,
      PRIMARY KEY (stream,seq)
    )`);
}

export async function initialize(stream, base) {
  const target = {
    base: base.manifest,
    end: 0,
    digest: digest(base.manifest, []),
    hashes: base.manifest.hashes,
  };
  await onArchive((db) =>
    db.query('INSERT INTO recovery_points VALUES ($1,$2,$3)', [stream, base.archive, target]),
  );
}

// Take the head, changes and all receiver hashes from the same snapshot.
// For concurrent workers, only completed deliveries belong to the recovery point.
export async function snapshot(pool, base, { completedOnly = false } = {}) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {
      rows: [head],
    } = await db.query(`SELECT position,
      EXISTS (SELECT FROM nestarc_inbox WHERE status <> 'COMPLETED') AS pending FROM stream_head`);
    if (head.pending && !completedOnly) throw new Error('Incomplete receiver transaction');
    const { rows } = await db.query('SELECT seq,event::text AS body FROM changes ORDER BY seq');
    const hashes = await contents(db, { completedOnly });
    await db.query('COMMIT');
    return { rows, target: { base, end: head.position, digest: digest(base, rows), hashes } };
  } finally {
    db.release(db.getTransactionStatus() !== 'I');
  }
}

export async function entries(db, stream) {
  return (
    await db.query('SELECT seq,body FROM archived_events WHERE stream=$1 ORDER BY seq', [stream])
  ).rows;
}

// B serializes publications for one stream. A stale or conflicting retry must
// never replace a point that already protects a later successful response.
export function publish(stream, { target, rows }, commit = (db) => db.query('COMMIT')) {
  ordered(target, rows);
  return onArchive(async (db) => {
    await db.query('BEGIN');
    await db.query("SET LOCAL synchronous_commit='on'");
    await db.query("SET LOCAL lock_timeout='3s'");
    const {
      rows: [{ target: prior }],
    } = await db.query('SELECT target FROM recovery_points WHERE stream=$1 FOR UPDATE', [stream]);
    if (target.end < prior.end) throw new Error('Stale recovery point');
    if (
      !isDeepStrictEqual(prior.base, target.base) ||
      digest(prior.base, rows.slice(0, prior.end)) !== prior.digest ||
      (target.end === prior.end && !isDeepStrictEqual(target, prior))
    ) {
      throw new Error('Conflicting recovery point');
    }
    await db.query(
      `INSERT INTO archived_events SELECT $1,seq,body
         FROM jsonb_to_recordset($2) AS e(seq integer,body text)
        ON CONFLICT (stream,seq) DO NOTHING`,
      [stream, JSON.stringify(rows.slice(prior.end))],
    );
    // Check the bytes actually stored, including any pre-existing entries.
    ordered(target, await entries(db, stream));
    if (target.end > prior.end) {
      await db.query('UPDATE recovery_points SET target=$2 WHERE stream=$1', [stream, target]);
    }
    await commit(db);
  });
}

export function confirmedReceiver(source, stream, base, commit) {
  return {
    async receive(message, rollback) {
      const result = await source.receive(message, rollback);
      if (result.conflict) return result;
      try {
        const copy = await snapshot(source.pool, base.manifest);
        // The duplicate path must satisfy the same durability condition.
        const completion = ordered(copy.target, copy.rows).find(
          (e) => e.inbox?.id === result.receipt.id,
        );
        if (
          !completion ||
          completion.inbox.status !== 'COMPLETED' ||
          completion.inbox.message_id !== message.messageId ||
          completion.receipt.tenant_id !== message.scope.id ||
          completion.receipt.action_id !== message.payload.actionId ||
          !isDeepStrictEqual(completion.inbox.payload, message.payload)
        ) {
          throw new Error('Missing matching completion');
        }
        await publish(stream, copy, commit);
        return result;
      } catch (error) {
        // The archive may have committed despite the lost response.
        return { ...result, unavailable: true, reason: error.code ?? error.message };
      }
    },
  };
}
