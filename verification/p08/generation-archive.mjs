import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { onArchive } from './durable-archive.mjs';
import { runTool } from './restore.mjs';
import { revisionArchive } from './revision-archive.mjs';
import { current } from './revision-state.mjs';

const checksum = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Reconstruct the chain independently of PostgreSQL's live apply function.
// UUIDs carry identity only. The previous generation and the committed
// journal position provide ordering across version resets.
function replay(events) {
  const heads = new Map();
  const generations = new Set();
  const grants = new Set();
  for (const row of events) {
    const key = JSON.stringify([row.tenant_id, row.member_id]);
    const prior = heads.get(key);
    if (!row.generation_id || !row.grant_id) throw new Error('Missing generation binding');
    if (prior?.generation_id !== row.generation_id) {
      // The trusted checkpoint contains generation one's active v2 admin.
      const valid = prior
        ? prior.role === null &&
          row.version === 1 &&
          row.role === 'member' &&
          row.previous_generation_id === prior.generation_id
        : row.version === 2 && row.role === 'admin' && row.previous_generation_id === null;
      if (!valid) throw new Error('Invalid generation transition');
      if (generations.has(row.generation_id) || grants.has(row.grant_id))
        throw new Error('Reused generation or grant');
      generations.add(row.generation_id);
      grants.add(row.grant_id);
    } else if (
      prior.role === null ||
      row.version !== prior.version + 1 ||
      row.grant_id !== prior.grant_id ||
      row.previous_generation_id !== prior.previous_generation_id
    ) {
      throw new Error('Invalid generation revision');
    }
    heads.set(key, row);
  }
  return [...heads.values()];
}

async function checkBindings(db, archive, rows) {
  const expected = [
    ...JSON.parse(archive.toString()),
    ...rows.map((r) => JSON.parse(r.body)).filter((e) => e.version === 1),
  ].map(({ tenant_id, member_id, generation_id, previous_generation_id, grant_id }) => ({
    tenant_id,
    member_id,
    generation_id,
    previous_generation_id,
    grant_id,
  }));
  const actual = (await db.query('SELECT * FROM issued_grants')).rows;
  if (!isDeepStrictEqual(new Set(actual), new Set(expected)))
    throw new Error('Grant registry differs from journal');
}

// project() has locked the local publication position and rejected any
// delayed decision. Only a complete validated chain can reset the version.
async function write(db, confirmed) {
  await db.query(
    `
    INSERT INTO publication AS p
      SELECT * FROM jsonb_populate_recordset(NULL::publication,$1)
    ON CONFLICT (tenant_id,member_id) DO UPDATE SET
      generation_id=excluded.generation_id,previous_generation_id=excluded.previous_generation_id,
      grant_id=excluded.grant_id,version=excluded.version,action_id=excluded.action_id,role=excluded.role
    WHERE p.generation_id<>excluded.generation_id OR (p.role IS NOT NULL AND p.version<excluded.version)`,
    [JSON.stringify(confirmed)],
  );
}

// pg_restore has loaded an old, private baseline. Replay each event using the
// same row locks as delivery. The entire catch-up and publication are atomic.
async function restoreBase(db, point) {
  if (!isDeepStrictEqual(await current(db), JSON.parse(point.archive.toString())))
    throw new Error('Mismatched restored member');
  await checkBindings(db, point.archive, []);
  for (const row of point.rows) {
    const {
      rows: [{ outcome }],
    } = await db.query('SELECT apply_revision($1::jsonb) AS outcome', [row.body]);
    if (outcome !== 'applied') throw new Error('Failed generation replay: ' + outcome);
  }
}

export const protocol = revisionArchive({
  stream: 'member-generations',
  replay,
  write,
  restoreBase,
  checkBindings,
});

const selection = ['--table=public.member_state', '--table=public.issued_grants'];

// The sender and workers are idle during this checkpoint. Keep both the
// custom-format backup and its logical reference state on the second server.
export async function backup(pool) {
  const dump = await runTool(pool, 'pg_dump', ['--format=custom', '--data-only', ...selection]);
  const base = await protocol.checkpoint(pool);
  await onArchive(async (db) => {
    await db.query('CREATE TABLE generation_backup (dump bytea NOT NULL, digest text NOT NULL)');
    await db.query('INSERT INTO generation_backup VALUES ($1,$2)', [dump, checksum(dump)]);
  });
  return base;
}

export async function restoreDump(pool) {
  const {
    rows: [{ dump, digest }],
  } = await onArchive((db) => db.query('SELECT * FROM generation_backup'));
  if (checksum(dump) !== digest) throw new Error('Damaged generation backup');
  await runTool(
    pool,
    'pg_restore',
    ['--single-transaction', '--exit-on-error', '--data-only', '--no-owner', '--no-privileges'],
    dump,
  );
  return dump.length;
}
