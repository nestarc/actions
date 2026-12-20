import assert from 'node:assert/strict';
import { test } from 'node:test';
import { receiver, sender } from './delivery.mjs';
import { deliver, redeliver } from './delivery-http.mjs';
import { checkpoints } from './frozen/checkpoints.mjs';

const observe = checkpoints('retention');

const day = 86_400_000;
const week = 7 * day;
const month = 30 * day;
const liveWindow = 250;

// Age at cleanup, payload retention, receipt retention, expected remaining data.
// These are experimental policies. Inbox has no automatic receipt expiry.
const cases = [
  ['no cleanup after 365 days', 365 * day, null, null, 'full'],
  ['before payload cutoff', week - 1, week, null, 'full'],
  ['at payload cutoff', week, week, null, 'full'],
  ['past payload cutoff', week + 1, week, null, 'fingerprint'],
  ['payload removed after 365 days', 365 * day, week, null, 'fingerprint'],
  ['before receipt cutoff', month - 1, week, month, 'fingerprint'],
  ['at receipt cutoff', month, week, month, 'fingerprint'],
  ['past receipt cutoff', month + 1, week, month, 'deleted'],
  ['31 days with 30-day receipt retention', 31 * day, null, month, 'deleted'],
  ['31 days with 90-day receipt retention', 31 * day, null, 90 * day, 'full'],
  ['elapsed time, purge payload', 'live', liveWindow, null, 'fingerprint'],
  ['elapsed time, delete receipt', 'live', null, liveWindow, 'deleted'],
];

async function receipts(pool) {
  return (
    await pool.query(`
    SELECT id, scope_kind, scope_id, source, consumer, message_id, event_type, schema_version,
           status, attempt_count, fingerprint, fingerprint_version, row_version::int,
           payload, payload IS NULL AS cleared, payload_purged, completed_at
      FROM public.nestarc_inbox`)
  ).rows;
}

// Count effects independently of the surviving Inbox rows, including after DELETE.
async function history(pool) {
  return (
    await pool.query(`
    SELECT inbox_id, tenant_id, message_id, action_id, member_id, role, xmin::text AS writer
      FROM member_history ORDER BY inbox_id`)
  ).rows;
}

async function ageReceipt(pool, id, age) {
  if (age === 'live') {
    // Wait on PostgreSQL's own clock. Leave the real timestamps untouched.
    await pool.query('SELECT pg_sleep($1)', [(liveWindow + 50) / 1000]);
  }
  const {
    rows: [clock],
  } = await pool.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS instant");
  const now = clock.instant.getTime();
  if (age !== 'live') {
    // Anchor to the same millisecond precision as the admin API's Date argument.
    // Move both timestamps equally, preserving the original processing duration.
    const result = await pool.query(
      `
      UPDATE public.nestarc_inbox
         SET received_at=$2::timestamptz-(completed_at-received_at), completed_at=$2
       WHERE id=$1 AND status='COMPLETED'`,
      [id, new Date(now - age)],
    );
    assert.equal(result.rowCount, 1);
  }
  const {
    rows: [row],
  } = await pool.query(
    `
    SELECT extract(epoch FROM ($2::timestamptz-completed_at))*1000 AS age
      FROM public.nestarc_inbox WHERE id=$1`,
    [id, clock.instant],
  );
  const elapsed = Number(row.age);
  if (age === 'live') assert.ok(elapsed > liveWindow);
  else assert.equal(elapsed, age);
  return { elapsed, cutoff: (duration) => new Date(now - duration) };
}

async function cleanup(inbox, original, age, payloadWindow, receiptWindow) {
  const { pool } = inbox;
  const { elapsed, cutoff } = await ageReceipt(pool, original.id, age);
  const [aged] = await receipts(pool);
  assert.deepEqual(aged, { ...original, completed_at: aged.completed_at });
  let retained = aged;
  let purged = 0;
  let removed = 0;
  if (payloadWindow !== null) {
    const before = cutoff(payloadWindow);
    purged = await inbox.purge(original.scope_id, before);
    assert.equal(purged, Number(!aged.payload_purged && elapsed > payloadWindow));
    assert.equal(await inbox.purge(original.scope_id, before), 0);
    if (purged) {
      retained = {
        ...aged,
        payload: null,
        cleared: true,
        payload_purged: true,
        row_version: aged.row_version + 1,
      };
    }
    assert.deepEqual(await receipts(pool), [retained]);
  }
  if (receiptWindow !== null) {
    // Simulate a host's physical-deletion policy in this disposable receiver only.
    const result = await pool.query(
      `
      DELETE FROM public.nestarc_inbox
       WHERE scope_kind='tenant' AND scope_id=$1 AND id=$2
         AND status='COMPLETED' AND completed_at < $3::timestamptz
       RETURNING id`,
      [original.scope_id, original.id, cutoff(receiptWindow)],
    );
    removed = result.rowCount;
    assert.deepEqual(result.rows, elapsed > receiptWindow ? [{ id: original.id }] : []);
  }
  const remaining = await receipts(pool);
  assert.deepEqual(remaining, removed ? [] : [retained]);
  return { elapsed, purged, removed, retained: remaining[0] ?? null };
}

function checkExecution(result, priorId) {
  const fresh = priorId === null;
  assert.equal(result.receipt.kind, fresh ? 'accepted' : 'duplicate');
  assert.equal(result.receipt.status, fresh ? 'PENDING' : 'COMPLETED');
  if (!fresh) assert.equal(result.receipt.id, priorId);
  assert.equal(result.claims, Number(fresh));
  assert.equal(result.writes, Number(fresh));
  const row = result.rows.find((r) => r.id === result.receipt.id);
  assert.equal(row.status, 'COMPLETED');
  assert.equal(row.attempt_count, 1);
  if (fresh) assert.equal(row.xid, row.writer);
  return row;
}

async function begin(t, mode) {
  const outbox = await sender(t);
  const inbox = await receiver(t);
  const { pool } = inbox;
  const first = await deliver(outbox, inbox, mode);
  const initial = checkExecution(first, null);
  if (mode === 'drop') await outbox.check('PENDING', 1, first.error);
  else await outbox.check('SENT', 0);
  const { scope, messageId, payload } = first.message;
  const effect = {
    inbox_id: initial.id,
    tenant_id: scope.id,
    message_id: messageId,
    action_id: payload.actionId,
    member_id: payload.memberId,
    role: payload.role,
    writer: initial.writer,
  };
  assert.deepEqual(await history(pool), [effect]);
  const [original] = await receipts(pool);
  assert.equal(original.id, initial.id);
  assert.equal(original.message_id, messageId);
  assert.equal(original.scope_id, scope.id);
  assert.deepEqual(original.payload, payload);
  assert.equal(original.payload_purged, false);
  assert.match(original.fingerprint, /^[a-f0-9]{64}$/);
  observe(t.name + '/first', {
    kind: first.receipt.kind,
    status: initial.status,
    writes: first.writes,
  });
  return { outbox, inbox, first, initial, original, effect };
}

function checkReplacement(original, effect, current, after, effects) {
  assert.notEqual(current.id, original.id);
  assert.notEqual(current.writer, effect.writer);
  assert.equal(after.length, 1);
  // Same message identity, fingerprint and content. Only the receipt ID and time change.
  assert.deepEqual(after[0], { ...original, id: current.id, completed_at: after[0].completed_at });
  assert.equal(effects.length, 2);
  assert.deepEqual(
    effects.find((e) => e.inbox_id === original.id),
    effect,
  );
  assert.deepEqual(
    effects.find((e) => e.inbox_id === current.id),
    { ...effect, inbox_id: current.id, writer: current.writer },
  );
}

for (const [name, age, payloadWindow, receiptWindow, expected] of cases) {
  test(name, async (t) => {
    const { outbox, inbox, initial, original, effect } = await begin(t, 'drop');
    const { pool } = inbox;

    const { elapsed, purged, removed, retained } = await cleanup(
      inbox,
      original,
      age,
      payloadWindow,
      receiptWindow,
    );
    assert.equal(!retained ? 'deleted' : retained.cleared ? 'fingerprint' : 'full', expected);
    assert.deepEqual(await history(pool), [effect]);
    observe(name + '/cleanup', { purged, removed, cleared: retained?.cleared ?? null });
    t.diagnostic(`age=${elapsed}ms, purged=${purged}, deleted=${removed}, remaining=${expected}`);

    let retries = 1;
    if (expected === 'fingerprint') {
      // Prove that comparison still works without the original payload.
      const changed = await deliver(outbox, inbox, 'changed');
      assert.equal(changed.conflict, 'IDENTITY_CONFLICT');
      assert.equal(changed.writes, 0);
      await outbox.check('PENDING', ++retries, changed.error);
      assert.deepEqual(await receipts(pool), [retained]);
      assert.deepEqual(await history(pool), [effect]);
      observe(name + '/changed', { conflict: changed.conflict, writes: changed.writes });
      t.diagnostic('HTTP 409, IDENTITY_CONFLICT after payload cleanup');
    }

    // Lose the reply again so the same event also tests the replacement receipt.
    const late = await deliver(outbox, inbox, 'drop');
    await outbox.check('PENDING', ++retries, late.error);
    const current = checkExecution(late, expected === 'deleted' ? null : initial.id);
    const after = await receipts(pool);
    const effects = await history(pool);
    if (expected === 'deleted') {
      checkReplacement(original, effect, current, after, effects);
    } else {
      assert.deepEqual(after, [retained]);
      assert.deepEqual(effects, [effect]);
    }
    observe(name + '/late', {
      kind: late.receipt.kind,
      writes: late.writes,
      original: current.id === initial.id,
      effects: effects.length,
    });
    const last = await deliver(outbox, inbox, 'ack');
    checkExecution(last, current.id);
    await outbox.replay();
    await outbox.check('SENT', retries, late.error);
    assert.deepEqual(await receipts(pool), after);
    assert.deepEqual(await history(pool), effects);
    observe(name + '/ack', { kind: last.receipt.kind, writes: last.writes, retries });
    t.diagnostic(
      `late=${late.receipt.kind}, Inbox ${initial.id} → ${current.id}, ` +
        `writers=${effects.map((e) => e.writer).join(',')}, committed=${effects.length}, final=duplicate`,
    );
  });
}

test('redeliver the archived HTTP message after SENT, across both cleanup stages', async (t) => {
  const { outbox, inbox, first, initial, original, effect } = await begin(t, 'ack');
  const archived = structuredClone(first.message);
  let extra = 0;
  await outbox.poll(() => extra++);
  assert.equal(extra, 0);

  const day8 = await cleanup(inbox, original, 8 * day, week, month);
  assert.equal(day8.purged, 1);
  assert.equal(day8.removed, 0);
  const firstRetry = await redeliver(inbox, archived);
  checkExecution(firstRetry, initial.id);
  assert.deepEqual(await receipts(inbox.pool), [day8.retained]);
  assert.deepEqual(await history(inbox.pool), [effect]);
  observe(t.name + '/day-8', {
    purged: day8.purged,
    removed: day8.removed,
    kind: firstRetry.receipt.kind,
    writes: firstRetry.writes,
  });

  const day31 = await cleanup(inbox, day8.retained, 31 * day, week, month);
  assert.equal(day31.purged, 0);
  assert.equal(day31.removed, 1);
  assert.deepEqual(await history(inbox.pool), [effect]);
  const secondRetry = await redeliver(inbox, archived);
  const replacement = checkExecution(secondRetry, null);
  const after = await receipts(inbox.pool);
  const effects = await history(inbox.pool);
  checkReplacement(original, effect, replacement, after, effects);
  observe(t.name + '/day-31', {
    purged: day31.purged,
    removed: day31.removed,
    kind: secondRetry.receipt.kind,
    effects: effects.length,
  });
  const last = await redeliver(inbox, archived);
  checkExecution(last, replacement.id);
  assert.deepEqual(await receipts(inbox.pool), after);
  assert.deepEqual(await history(inbox.pool), effects);
  await outbox.replay();
  await outbox.check('SENT', 0);
  observe(t.name + '/final', { kind: last.receipt.kind, writes: last.writes, extra });
  t.diagnostic(
    `archive, Outbox SENT retries=0, day 8 duplicate, day 31 accepted, ` +
      `writers=${initial.writer},${replacement.writer}, committed=2, final=duplicate`,
  );
});
