import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { actor, fixture } from '../../tests/postgres/fixture.cjs';
import { installCandidate } from './candidate.mjs';
import { installOutbox } from './delivery.mjs';
import { digest, ordered } from './journal.mjs';
import { transaction } from './revision-state.mjs';

export const stream = 'actions-producer';
export const caller = (grantId) => ({ ...actor, grantId });
const tables = [
  'demo_members',
  'demo_grants',
  'demo_permissions',
  'nestarc_actions',
  'nestarc_action_events',
  'approval_bindings',
  'demo_outbox',
  'outbox_events',
];
const sequences = [
  'demo_policy_revision',
  'demo_permissions_issuance_id_seq',
  'nestarc_action_events_event_id_seq',
];
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export async function producer(t, active) {
  const db = await fixture(t, { legacy: true });
  const actions = await installCandidate(db, 'issuance');
  const dispatch = await installOutbox(db);
  const { owner, schema } = db;
  // Recovery starts with a locally controlled, closed gate. It is excluded
  // from the backup, so restoring yesterday's open producer cannot open it.
  await owner.query(`
    CREATE TABLE producer_gate (ready boolean NOT NULL);
    GRANT SELECT ON producer_gate TO ${schema}_app;
    ALTER TABLE demo_members ADD generation_id uuid NOT NULL DEFAULT gen_random_uuid();
    ALTER TABLE demo_grants ADD generation_id uuid;
    UPDATE demo_grants g SET generation_id=m.generation_id FROM demo_members m
      WHERE m.tenant_id=g.tenant_id AND m.member_id=g.member_id;
    ALTER TABLE demo_grants ALTER generation_id SET NOT NULL;
    ALTER TABLE demo_grants ENABLE ROW LEVEL SECURITY;
    CREATE POLICY active_members ON demo_grants TO ${schema}_app USING (
      tenant_id=current_setting('nestarc.tenant_id',true)
      AND (SELECT ready FROM producer_gate)
      AND EXISTS (SELECT FROM demo_members m WHERE m.tenant_id=demo_grants.tenant_id
        AND m.member_id=demo_grants.member_id AND m.generation_id=demo_grants.generation_id)
    );
  `);
  await owner.query('INSERT INTO producer_gate VALUES ($1)', [active]);
  // The test publisher uses an administrative pool. Keep it stopped until
  // the same one-way transition that releases Actions authorization.
  async function poll(...args) {
    const {
      rows: [gate],
    } = await owner.query('SELECT ready FROM producer_gate');
    if (!gate.ready) throw new Error('Producer is closed');
    return dispatch(...args);
  }
  return { ...db, actions, poll };
}

// Keep all row hashes on PostgreSQL's JSONB text path, including timestamps
// with microseconds. These administrative cuts have no concurrent writers.
export async function state(db) {
  const rows = tables.map(
    (table) =>
      `(SELECT coalesce(jsonb_agg(t ORDER BY to_jsonb(t))::text,'[]') FROM ${table} t) AS ${table}`,
  );
  const next = sequences.map(
    (seq) => `(SELECT (last_value + is_called::int)::text FROM ${seq}) AS ${seq}`,
  );
  const {
    rows: [record],
  } = await db.query('SELECT ' + [...rows, ...next].join(','));
  return {
    hashes: {
      ...Object.fromEntries(tables.map((k) => [k, sha256(record[k])])),
      counters: sha256(JSON.stringify(sequences.map((k) => record[k]))),
    },
    next: Object.fromEntries(sequences.map((k) => [k, record[k]])),
  };
}

function tool(name, args, bytes) {
  const container = process.env.P08_BACKUP_CONTAINER;
  if (!/^[a-f0-9]{64}$/.test(container))
    throw new Error('Expected a disposable PostgreSQL container');
  return execFileSync(
    'docker',
    [
      'exec',
      '-i',
      container,
      name,
      '-U',
      'actions_test',
      '-d',
      'actions_test',
      '--data-only',
      ...args,
    ],
    { input: bytes, stdio: 'pipe', timeout: 30000 },
  );
}

export async function checkpoint({ owner, schema }) {
  const archive = tool('pg_dump', [
    '--format=custom',
    ...tables.map((k) => '--table=' + schema + '.' + k),
  ]);
  const manifest = { schema, digest: sha256(archive), ...(await state(owner)) };
  // Each captured row belongs to the same transaction as its mutation.
  // A single transactional counter assigns committed, gap-free positions.
  await owner.query(`
    CREATE TABLE stream_head(position integer NOT NULL);
    INSERT INTO stream_head VALUES(0);
    CREATE TABLE changes(seq integer PRIMARY KEY, event jsonb NOT NULL);
    GRANT SELECT,UPDATE ON stream_head TO ${schema}_app;
    GRANT INSERT ON changes TO ${schema}_app;
    CREATE FUNCTION log_delta() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    BEGIN
      WITH n AS (UPDATE stream_head SET position=position+1 RETURNING position)
      INSERT INTO changes SELECT position,jsonb_build_object(
        -- Text keeps bigint identity values out of JavaScript's Number parser.
        'relation',TG_TABLE_NAME,'prior',to_jsonb(OLD)::text,'after',to_jsonb(NEW)::text) FROM n;
      RETURN NULL;
    END $$;
    ${tables
      .map(
        (k) => `CREATE TRIGGER log_delta AFTER INSERT OR UPDATE OR DELETE ON ${k}
                    FOR EACH ROW EXECUTE FUNCTION log_delta();`,
      )
      .join('\n')}
  `);
  return { archive, manifest };
}

export async function seal({ owner }, base) {
  const { rows } = await owner.query('SELECT seq,event::text AS body FROM changes ORDER BY seq');
  const {
    rows: [{ position: end }],
  } = await owner.query('SELECT position FROM stream_head');
  const target = { base, end, digest: digest(base, rows), ...(await state(owner)) };
  ordered(target, rows);
  return { target, rows };
}

// ALTER SEQUENCE RESTART rolls back with the promotion.
async function verify(db, point) {
  for (const seq of sequences) {
    const n = point.next[seq];
    assert.match(n, /^[1-9][0-9]*$/);
    await db.query(`ALTER SEQUENCE ${seq} RESTART WITH ${n}`);
  }
  assert.deepEqual(
    await state(db),
    { hashes: point.hashes, next: point.next },
    'Producer differs from recovery point',
  );
}

export async function loadBase({ owner, schema }, base, archive) {
  assert.equal(sha256(archive), base.digest);
  assert.match(base.schema, /^actions_[a-f0-9]{32}$/);
  // Custom-format dumps are schema-qualified. Create a shadow schema in
  // this fresh cluster, then copy only the data into the new host schema.
  await owner.query('CREATE SCHEMA ' + base.schema);
  try {
    for (const k of tables) await owner.query(`CREATE TABLE ${base.schema}.${k} (LIKE ${k})`);
    tool(
      'pg_restore',
      [
        '--single-transaction',
        '--exit-on-error',
        '--no-owner',
        '--no-privileges',
        ...tables.map((k) => '--table=' + k),
      ],
      archive,
    );
    await transaction(owner, async (db) => {
      await db.query('TRUNCATE ' + tables.join(','));
      await withTriggersOff(db, async () => {
        for (const k of tables)
          await db.query(
            `INSERT INTO ${schema}.${k} OVERRIDING SYSTEM VALUE SELECT * FROM ${base.schema}.${k}`,
          );
      });
      await verify(db, base);
    });
  } finally {
    await owner.query('DROP SCHEMA ' + base.schema + ' CASCADE');
  }
}

// Replaying a grant row must preserve its policy revision. Replaying a
// staged effect must not emit a second Outbox row. Foreign keys stay active.
async function withTriggersOff(db, work) {
  const toggle = async (mode) => {
    for (const k of ['demo_grants', 'demo_permissions', 'demo_outbox'])
      await db.query(`ALTER TABLE ${k} ${mode} TRIGGER USER`);
  };
  await toggle('DISABLE');
  await work();
  await toggle('ENABLE');
}

const updates = {
  demo_members: 'role,version,generation_id',
  demo_grants: 'version,revoked_at',
  nestarc_actions: 'state,approver_id,expires_at_ms,result',
  outbox_events:
    'status,updated_at,processed_at,next_attempt_at,retry_count,last_error,claim_token,lease_expires_at',
};

async function applyDelta(db, { relation: k, prior, after }) {
  assert.ok(tables.includes(k));
  let result;
  if (!prior) {
    result = await db.query(
      `INSERT INTO ${k} OVERRIDING SYSTEM VALUE
      SELECT * FROM jsonb_populate_record(NULL::${k},$1)`,
      [after],
    );
  } else if (!after) {
    result = await db.query(`DELETE FROM ${k} t WHERE to_jsonb(t)=$1`, [prior]);
  } else {
    const columns = updates[k];
    if (!columns) throw new Error('Unsupported producer mutation');
    result = await db.query(
      `UPDATE ${k} t SET (${columns})=(SELECT ${columns}
      FROM jsonb_populate_record(NULL::${k},$1)) WHERE to_jsonb(t)=$2`,
      [after, prior],
    );
  }
  assert.equal(result.rowCount, 1, 'Each delta must match exactly one row');
}

export async function recover({ owner }, target, copies, finish) {
  const events = ordered(target, copies);
  return transaction(
    owner,
    async (db) => {
      const {
        rows: [{ ready }],
      } = await db.query('SELECT ready FROM producer_gate FOR UPDATE');
      const before = await state(db);
      if (ready) {
        assert.deepEqual(before, { hashes: target.hashes, next: target.next });
        return 'verified';
      }
      if (!isDeepStrictEqual(before, { hashes: target.base.hashes, next: target.base.next }))
        throw new Error('Mismatched producer baseline');
      await withTriggersOff(db, async () => {
        for (const event of events) await applyDelta(db, event);
      });
      await verify(db, target);
      await db.query('UPDATE producer_gate SET ready=true');
      return 'recovered';
    },
    finish,
  );
}
