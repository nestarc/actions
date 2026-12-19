import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { route } from './delivery.mjs';
import { fingerprint } from './effect-receipts.mjs';
import { historyEffect } from './effects.mjs';

const tables = ['member_history', 'effect_receipts', 'nestarc_inbox'];
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const emptyTable = sha256('[]');

export async function runTool(db, tool, args, input) {
  const container = process.env.P08_BACKUP_CONTAINER;
  const {
    rows: [row],
  } = await db.query('SELECT current_database() AS name');
  if (!/^[a-f0-9]{64}$/.test(container) || !/^p08_receiver_[a-f0-9]{32}$/.test(row.name)) {
    throw new Error('Expected a disposable P08 receiver from the PostgreSQL test runner');
  }
  return execFileSync(
    'docker',
    ['exec', '-i', container, tool, '-U', 'actions_test', '-d', row.name, ...args],
    { input, stdio: 'pipe', timeout: 30000 },
  );
}

// Hash all application columns, including Inbox payloads, IDs and timestamps.
// SQL JSONB keeps microseconds intact. One statement sees a single MVCC snapshot.
export async function contents(db, { completedOnly = false } = {}) {
  const projections = tables.map(
    (table) => `(SELECT COALESCE(jsonb_agg(r ORDER BY to_jsonb(r))::text, '[]')
                  FROM public.${table} r
                  ${completedOnly && table === 'nestarc_inbox' ? "WHERE r.status='COMPLETED'" : ''}) AS ${table}`,
  );
  const {
    rows: [row],
  } = await db.query('SELECT ' + projections.join(', '));
  return Object.fromEntries(tables.map((table) => [table, sha256(row[table])]));
}

async function transaction(pool, begin, work) {
  const db = await pool.connect();
  try {
    await db.query(begin);
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export function checkpoint(pool) {
  return transaction(pool, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', async (db) => {
    const {
      rows: [{ snapshot }],
    } = await db.query('SELECT pg_export_snapshot() AS snapshot');
    const hashes = await contents(db);
    const archive = await runTool(db, 'pg_dump', [
      '--format=custom',
      '--data-only',
      '--snapshot',
      snapshot,
      ...tables.map((table) => '--table=public.' + table),
    ]);
    // The driver retains the trusted manifest separately from the restore candidate.
    return { archive, manifest: { hashes, digest: sha256(archive) } };
  });
}

async function load(pool, archive, selected) {
  await runTool(
    pool,
    'pg_restore',
    [
      '--single-transaction',
      '--exit-on-error',
      '--data-only',
      '--no-owner',
      '--no-privileges',
      ...selected.map((table) => '--table=' + table),
    ],
    archive,
  );
}

// Fault injection only. The three bits select pre/post data for history, receipt and Inbox.
export async function mix(pool, before, after, bits) {
  if (!/^[01]{3}$/.test(bits)) throw new Error('Invalid restore selection');
  for (const [bit, backup] of [
    ['0', before],
    ['1', after],
  ]) {
    const selected = tables.filter((_, i) => bits[i] === bit);
    if (selected.length) await load(pool, backup.archive, selected);
  }
  return Object.fromEntries(
    tables.map((table, i) => [table, (bits[i] === '1' ? after : before).manifest.hashes[table]]),
  );
}

// Restore into an empty, isolated receiver. Never patch a live database.
export async function restore(pool, target, archive) {
  if (!target || !archive || sha256(archive) !== target.digest) {
    throw new Error('Missing or mismatched recovery archive');
  }
  await load(pool, archive, tables);
}

// Narrow fallback for this one-event fixture. The original, independently
// verified completion contains every field needed to reconstruct both rows.
export function rebuildFromInbox(pool, target) {
  return transaction(pool, 'BEGIN', async (db) => {
    await db.query(`LOCK TABLE public.nestarc_inbox, public.member_history, public.effect_receipts
                    IN SHARE ROW EXCLUSIVE MODE`);
    const original = await contents(db);
    if (!target || original.nestarc_inbox !== target.hashes.nestarc_inbox) {
      throw new Error('Unverified Inbox');
    }
    const { rows } = await db.query(
      `SELECT id, scope_id, message_id, payload FROM public.nestarc_inbox
        WHERE status='COMPLETED' AND NOT payload_purged AND payload IS NOT NULL
          AND scope_kind='tenant' AND source='members'
          AND consumer=$1 AND event_type=$2 AND schema_version=$3`,
      [route.consumer, route.eventType, route.schemaVersion],
    );
    if (rows.length !== 1) throw new Error('Expected one recoverable completion');
    const { id, scope_id, message_id, payload } = rows[0];
    const { actionId, memberId, role } = payload;
    const key = [scope_id, actionId, historyEffect];
    // Never replace an existing row, re-run the handler or use an incoming retry as evidence.
    if (original.member_history === emptyTable) {
      await db.query(
        `INSERT INTO public.member_history
           (tenant_id, message_id, action_id, member_id, role, inbox_id) VALUES ($1,$2,$3,$4,$5,$6)`,
        [scope_id, message_id, actionId, memberId, role, id],
      );
    }
    if (original.effect_receipts === emptyTable) {
      await db.query(
        `INSERT INTO public.effect_receipts (tenant_id, action_id, effect_type, fingerprint)
         VALUES ($1,$2,$3,decode($4,'hex'))`,
        [...key, fingerprint(key, memberId, role)],
      );
    }
    if (!isDeepStrictEqual(await contents(db), target.hashes)) {
      throw new Error('Reconstruction does not match recovery point');
    }
  });
}

// Only this entry point can deliver public traffic. Staging has no other writers.
export function recoveryGate(target) {
  let active;
  return {
    async promote(stage) {
      if (!target || !isDeepStrictEqual(await contents(stage.pool), target.hashes)) {
        throw new Error('Unverified recovery point');
      }
      // No await between the single-winner check and publishing the receiver.
      if (active) throw new Error('Receiver already open');
      active = stage;
    },
    async receive(message, rollback) {
      if (!active) return { unavailable: true };
      return active.receive(message, rollback);
    },
  };
}
