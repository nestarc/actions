import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { onArchive } from './durable-archive.mjs';
import { checkBusiness, effects, send } from './external-provider.mjs';

export const policies = {
  race: 'keyed',
  lost: 'keyed',
  crash: 'keyed',
  blind: 'unsafe',
  accepted: 'quarantine',
  absent: 'quarantine',
};

export async function installDispatch() {
  await onArchive((db) =>
    db.query(`
    CREATE TABLE intents (
      reference text PRIMARY KEY, scenario text NOT NULL, policy text NOT NULL,
      kind text NOT NULL, payload jsonb NOT NULL,
      state text NOT NULL DEFAULT 'queued', result uuid, attempts integer NOT NULL DEFAULT 0,
      UNIQUE(scenario,kind)
    )`),
  );
}

// Outbox success means the three instructions were durably queued on B.
// A repeated event gets the same keys even if its transport ID changed.
export async function enqueue(scenario, message) {
  const { memberId, actionId, role } = message.payload;
  const bodies = {
    payment: { customer: memberId, cents: 1000, currency: 'USD' },
    email: { to: memberId + '@example.invalid', template: 'role-change', role },
    api: { resource: memberId, operation: 'add-seat', count: 1 },
  };
  await onArchive(async (db) => {
    await db.query('BEGIN');
    for (const [kind, payload] of Object.entries(bodies)) {
      const reference = createHash('sha256')
        .update(JSON.stringify(['external/v1', message.scope.id, actionId, kind]))
        .digest('hex');
      const { rowCount } = await db.query(
        `
        INSERT INTO intents AS i (reference,scenario,policy,kind,payload)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (reference) DO UPDATE
           SET reference=excluded.reference
         WHERE (i.scenario,i.policy,i.kind,i.payload) =
          (excluded.scenario,excluded.policy,excluded.kind,excluded.payload)`,
        [reference, scenario, policies[scenario], kind, payload],
      );
      if (!rowCount) throw new Error('Conflicting external intent');
    }
    await db.query('COMMIT');
  });
}

export async function jobs(scenario) {
  const rows = await onArchive(
    async (db) =>
      (await db.query('SELECT * FROM intents WHERE scenario=$1 ORDER BY kind', [scenario])).rows,
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['api', 'email', 'payment'],
  );
  return rows;
}

// Run only during recovery, after the old senders have stopped.
export async function quarantinePending() {
  const { rowCount } = await onArchive((db) =>
    db.query(`
    UPDATE intents SET state='unknown'
      WHERE state='started' AND policy='quarantine'`),
  );
  return rowCount;
}

// Commit the attempt before making any external call. An unknown outcome
// at a legacy endpoint must survive both worker and source loss.
export async function dispatch(reference, mode) {
  const job = await onArchive(
    async (db) =>
      (
        await db.query(
          `
    UPDATE intents SET state='started',attempts=attempts+1
     WHERE reference=$1 AND (state='queued' OR (state='started' AND policy IN ('keyed','unsafe')))
    RETURNING *`,
          [reference],
        )
      ).rows[0],
  );
  if (!job) return;
  const response = await send(job, mode);
  if (!response) return;
  assert.ok([200, 201].includes(response.status));
  const update = await onArchive((db) =>
    db.query(
      `
    UPDATE intents SET result=$2,state='done'
    WHERE reference=$1 AND (state='started' OR (state='done' AND result=$2))`,
      [reference, response.body],
    ),
  );
  assert.equal(update.rowCount, 1);
  return response;
}

// Count real provider-side applications independently of sender state.
export async function check(job, count, state, attempts) {
  assert.equal(job.state, state);
  assert.equal(job.attempts, attempts);
  const rows = await effects(job.reference);
  await checkBusiness(job, count);
  assert.equal(rows.length, count);
  for (const { kind, payload } of rows) {
    assert.equal(kind, job.kind);
    assert.deepEqual(payload, job.payload);
  }
  if (state === 'done') assert.ok(rows.some((row) => row.result === job.result));
  else assert.equal(job.result, null);
  return rows.map((row) => row.result);
}
