import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { entries, initialize, onArchive, publish } from './durable-archive.mjs';
import { digest, ordered } from './journal.mjs';
import { captureRevisions, current, project, transaction } from './revision-state.mjs';

const stream = 'member-revisions';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const commit = (db) => db.query('COMMIT');

// Replay in memory before writing any current rows. A deleted member's old
// payload never needs to enter the restored business table or public view.
export function fold(archive, target, rows) {
  if (hash(archive) !== target.base.digest) throw new Error('Mismatched revision base');
  const heads = new Map();
  for (const event of [...JSON.parse(archive.toString()), ...ordered(target, rows)]) {
    const key = JSON.stringify([event.tenant_id, event.member_id]);
    const previous = heads.get(key);
    if (previous?.role === null) throw new Error('Revision after deletion');
    if (event.version !== (previous?.version ?? 0) + 1 || (!previous && event.role === null))
      throw new Error('Broken revision sequence');
    heads.set(key, event);
  }
  return [...heads.values()];
}

// The experiment has a fixed cohort. Save a nonempty logical snapshot at
// revision 1 before starting the post-backup journal.
export async function checkpoint(pool) {
  const archive = Buffer.from(JSON.stringify(await current(pool)));
  const base = { archive, manifest: { digest: hash(archive) } };
  await captureRevisions(pool);
  await onArchive((db) => db.query('ALTER TABLE recovery_points ADD COLUMN confirmed jsonb'));
  await initialize(stream, base);
  return base;
}

export async function snapshot(pool, base) {
  return transaction(pool, async (db) => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows } = await db.query('SELECT seq,event::text AS body FROM changes ORDER BY seq');
    const {
      rows: [{ position: end }],
    } = await db.query('SELECT position FROM stream_head');
    const target = { base: base.manifest, end, digest: digest(base.manifest, rows) };
    if (!isDeepStrictEqual(fold(base.archive, target, rows), await current(db)))
      throw new Error('Unjournaled revision');
    return { target, rows };
  });
}

export function replicate(point, finish) {
  return publish(stream, point, finish);
}

// Storing events and deciding which prefix may be exposed are separate
// durable writes. A delayed confirmation cannot approve a different batch.
export function decide(candidate, finish = commit) {
  return onArchive(async (db) => {
    await db.query('BEGIN');
    await db.query("SET LOCAL synchronous_commit='on'");
    const {
      rows: [point],
    } = await db.query('SELECT archive,target FROM recovery_points WHERE stream=$1 FOR UPDATE', [
      stream,
    ]);
    if (!isDeepStrictEqual(point.target, candidate)) throw new Error('Superseded decision');
    fold(point.archive, point.target, await entries(db, stream));
    await db.query('UPDATE recovery_points SET confirmed=target WHERE stream=$1', [stream]);
    await finish(db);
  });
}

export function readArchive() {
  return onArchive(async (db) => {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {
      rows: [{ archive, target, decision }],
    } = await db.query(
      'SELECT archive,target,confirmed AS decision FROM recovery_points WHERE stream=$1',
      [stream],
    );
    const rows = await entries(db, stream);
    const prepared = fold(archive, target, rows);
    if (!decision || decision.end > target.end || !isDeepStrictEqual(decision.base, target.base))
      throw new Error('Invalid confirmed prefix');
    const confirmed = fold(archive, decision, rows.slice(0, decision.end));
    await db.query('COMMIT');
    return { archive, target, rows, prepared, decision, confirmed };
  });
}

export async function expose(pool, { afterRead, finish } = {}) {
  const point = await readArchive();
  if (afterRead) await afterRead(point.decision.end);
  return transaction(pool, (db) => project(db, point), finish);
}

// Restore receiver state and its publication boundary atomically. Retrying
// after a lost response must verify the existing state and leave it intact.
export async function recover(pool, finish) {
  const point = await readArchive();
  return transaction(
    pool,
    async (db) => {
      const {
        rows: [head],
      } = await db.query('SELECT position FROM published_head FOR UPDATE');
      if (head.position === -1) {
        await db.query(
          'INSERT INTO member_state SELECT * FROM jsonb_populate_recordset(NULL::member_state,$1)',
          [JSON.stringify(point.prepared)],
        );
        await captureRevisions(db, point.rows);
      }
      if (!isDeepStrictEqual(await current(db), point.prepared))
        throw new Error('Incorrect recovered member state');
      const { rows } = await db.query('SELECT seq,event::text AS body FROM changes ORDER BY seq');
      if (!isDeepStrictEqual(rows, point.rows)) throw new Error('Incorrect recovered journal');
      return project(db, point);
    },
    finish,
  );
}
