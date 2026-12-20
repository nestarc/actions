import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { batchSender } from './batch-sender.mjs';
import { interrupt } from './catchup-faults.mjs';
import { catchUp } from './catchup.mjs';
import { redeliver } from './delivery-http.mjs';
import { capture, journal, seal } from './journal.mjs';
import { evidence, receiptReceiver } from './receipt-fixture.mjs';
import { checkpoint, contents, recoveryGate, restore } from './restore.mjs';
import { checkpoints } from './frozen/checkpoints.mjs';

const observe = checkpoints('catchup');
const id = (m) => m.payload.actionId;
const replace = (m) => ({ ...m, messageId: randomUUID() });

async function loadBase(t, base) {
  const stage = await receiptReceiver(t);
  await restore(stage.pool, base.manifest, base.archive);
  assert.deepEqual(await contents(stage.pool), base.manifest.hashes);
  assert.equal((await evidence(stage.pool)).applied, 2);
  return stage;
}

// This oracle uses the original deliveries and deletion requests. The recovery
// code only receives the base, the trusted digests and durable journal records.
function counts({ applied, history, receipts, inbox }) {
  return { applied, history, receipts: receipts.length, inbox };
}

async function checkRows(op, pool, messages, deleted, inserts, extra = 0) {
  const [state, history, payloads] = await Promise.all([
    evidence(pool),
    pool.query('SELECT action_id, tenant_id, member_id, role, message_id FROM member_history'),
    pool.query(`SELECT payload->>'actionId' AS action_id, status FROM nestarc_inbox`),
  ]);
  const expected = messages
    .filter((m) => !deleted.has(id(m)))
    .map((m) => ({
      action_id: id(m),
      tenant_id: m.scope.id,
      member_id: m.payload.memberId,
      role: m.payload.role,
      message_id: m.messageId,
    }));
  assert.equal(state.applied, inserts);
  assert.equal(state.history, expected.length);
  assert.deepEqual(new Set(history.rows), new Set(expected));
  assert.deepEqual(state.receipts.map((r) => r.action_id).sort(), messages.map(id).sort());
  assert.equal(state.inbox, expected.length + extra);
  assert.ok(payloads.rows.every((r) => r.status === 'COMPLETED' && !deleted.has(r.action_id)));
  assert.deepEqual(
    new Set(payloads.rows.map((r) => r.action_id)),
    new Set(expected.map((r) => r.action_id)),
  );
  observe(op, counts(state));
}

test('P08-12 restore a base and recover 100 subsequent effects', async (t) => {
  const archive = await journal(t);
  const sender = await batchSender(t);
  const messages = [];
  const deleted = new Set();
  let base, target, sourceName;
  await t.test(
    'capture completions and retirements, then remove the source database',
    async (t) => {
      const source = await receiptReceiver(t);
      const { pool } = source;
      const {
        rows: [info],
      } = await pool.query(
        "SELECT current_database() AS db, current_setting('server_version') AS version",
      );
      sourceName = info.db;
      const publish = async (message) => {
        const result = await redeliver(source, message);
        assert.equal(result.writes, 1);
        messages.push(message);
      };
      await sender.send(2, publish);
      base = await checkpoint(pool);
      await capture(pool);
      await sender.send(100, publish);
      assert.equal(messages.length, 102);
      await checkRows('source/commits', pool, messages, deleted, 102);
      await archive.copy(pool);
      assert.equal((await archive.read()).length, 100);

      // Exercise the running capture trigger with both retained and retired keys.
      for (const message of [messages[0], messages[2], messages.at(-1)]) {
        const same = await redeliver(source, message);
        const replacement = await redeliver(source, replace(message));
        assert.equal(same.receipt.kind, 'duplicate');
        assert.equal(replacement.receipt.kind, 'accepted');
        assert.equal(same.writes + replacement.writes, 0);
      }
      await checkRows('source/copies', pool, messages, deleted, 102, 3);

      // Delete one member of the base and every fifth post-backup history row.
      deleted.add(id(messages[0]));
      for (const message of messages.slice(2).filter((_, i) => i % 5 === 4))
        deleted.add(id(message));
      const removed = await pool.query(
        `WITH removed AS (DELETE FROM member_history WHERE action_id=ANY($1) RETURNING tenant_id,action_id)
         DELETE FROM nestarc_inbox i USING removed r
          WHERE i.scope_id=r.tenant_id AND i.payload->>'actionId'=r.action_id AND i.status='COMPLETED'
          RETURNING i.payload->>'actionId' AS action_id`,
        [[...deleted]],
      );
      assert.equal(removed.rowCount, 23);
      assert.deepEqual(new Set(removed.rows.map((row) => row.action_id)), deleted);
      await checkRows('source/retire', pool, messages, deleted, 102, 1);
      target = await seal(pool, base.manifest);
      assert.equal(target.end, 124);
      await archive.copy(pool);
      t.diagnostic(
        `PostgreSQL ${info.version}, base=2, applied=100, copies=3, retired=21, end=${target.end}, live=81`,
      );
    },
  );
  assert.ok(target);
  await sender.check();
  const events = await archive.read();
  assert.equal(events.length, 124);
  observe('source/journal', { end: target.end, entries: events.length, retired: deleted.size });

  await t.test(
    'a normal restore plus Outbox polling misses 100 effects and one retirement',
    async (t) => {
      const stage = await loadBase(t, base);
      const remaining = await stage.pool.query('SELECT datname FROM pg_database WHERE datname=$1', [
        sourceName,
      ]);
      assert.equal(remaining.rowCount, 0);
      await sender.check();
      await checkRows('control/base-only', stage.pool, messages.slice(0, 2), new Set(), 2);
      assert.ok(deleted.has(id(messages[0])));
      const gate = recoveryGate(target);
      assert.deepEqual(await redeliver(gate, messages[2], 503), { unavailable: true });
      await assert.rejects(gate.promote(stage), /Unverified recovery point/);
    },
  );

  await t.test(
    'recover from all journal records in reverse order with identical copies',
    async (t) => {
      const stage = await loadBase(t, base);
      const gate = recoveryGate(target);
      const copies = [...events].reverse().flatMap((e) => [e, e]);
      const result = await catchUp(stage, gate, target, copies);
      assert.deepEqual(result, {
        applied: true,
        live: 80,
        retired: 21,
      });
      observe('reverse/restore', result);
      await checkRows('reverse/recovered', stage.pool, messages, deleted, 82, 1);
      assert.deepEqual(await contents(stage.pool), target.hashes);
      const old = await redeliver(gate, replace(messages[0]));
      assert.ok(old.retired);
      assert.deepEqual(await contents(stage.pool), target.hashes);
    },
  );

  await t.test('control replaying just the original messages loses all 21 deletions', async (t) => {
    const stage = await loadBase(t, base);
    for (const message of messages.slice(2).reverse()) {
      assert.equal((await redeliver(stage, message)).writes, 1);
    }
    await checkRows('control/message-only', stage.pool, messages, new Set(), 102);
    assert.notDeepEqual(await contents(stage.pool), target.hashes);
    t.diagnostic('one obsolete base row survived, 20 retired histories and payloads reinserted');
  });

  await t.test(
    'reject missing, altered and conflicting journal entries before opening',
    async (t) => {
      const stage = await loadBase(t, base);
      const gate = recoveryGate(target);
      const changed = { ...events[0], body: events[0].body.replace('admin', 'member') };
      assert.notEqual(changed.body, events[0].body);
      for (const [label, copies, error] of [
        ['gap', events.filter((e) => e.seq !== 43), /Incomplete journal/],
        ['prefix', events.slice(0, -1), /Incomplete journal/],
        ['conflict', [...events, changed], /Conflicting copies/],
        ['changed', [changed, ...events.slice(1)], /Journal digest mismatch/],
        ['beyond-end', [...events, { ...events[0], seq: target.end + 1 }], /Invalid position/],
      ]) {
        await assert.rejects(catchUp(stage, gate, target, copies), error);
        const blocked = await redeliver(gate, messages.at(-1), 503);
        assert.deepEqual(blocked, { unavailable: true });
        observe('journal/' + label, { entries: copies.length, unavailable: blocked.unavailable });
        assert.deepEqual(await contents(stage.pool), base.manifest.hashes);
      }
      // A delayed last deletion completes the range. It was never safe to serve the prefix.
      await catchUp(stage, gate, target, events);
      await checkRows('journal/complete', stage.pool, messages, deleted, 82, 1);
      // The P08-10 writer alone still allows a new Inbox payload, even with zero history writes.
      const unguarded = await redeliver(stage, replace(messages[0]));
      assert.equal(unguarded.writes, 0);
      const { rows } = await stage.pool.query('SELECT payload FROM nestarc_inbox WHERE id=$1', [
        unguarded.receipt.id,
      ]);
      assert.deepEqual(rows, [{ payload: messages[0].payload }]);
      observe('control/unguarded', { writes: unguarded.writes, payloads: rows.length });
    },
  );

  await t.test('roll back a failure between history and Inbox reconstruction', async (t) => {
    const stage = await loadBase(t, base);
    const { pool } = stage;
    const gate = recoveryGate(target);
    const original = await evidence(pool);
    await pool.query(`
      CREATE FUNCTION stop_copy() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (SELECT count(*) FROM member_history)=81 AND (SELECT count(*) FROM effect_receipts)=102
           AND (SELECT count(*) FROM nestarc_inbox)=1 THEN
          RAISE EXCEPTION 'Interrupted Inbox reconstruction';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER stop_copy BEFORE INSERT ON nestarc_inbox FOR EACH ROW EXECUTE FUNCTION stop_copy()`);
    await assert.rejects(catchUp(stage, gate, target, events), /Interrupted Inbox reconstruction/);
    assert.deepEqual(await redeliver(gate, messages[0], 503), { unavailable: true });
    assert.deepEqual(await contents(pool), base.manifest.hashes);
    const rolledBack = await evidence(pool);
    assert.deepEqual(rolledBack, original);
    observe('interrupted/rollback', counts(rolledBack));
    await pool.query('DROP TRIGGER stop_copy ON nestarc_inbox');
    await catchUp(stage, gate, target, await archive.read());
    await checkRows('interrupted/retry', pool, messages, deleted, 82, 1);
  });

  await t.test(
    'survive two disconnects then process duplicate, reversed and delayed messages',
    async (t) => {
      const stage = await loadBase(t, base);
      const { pool } = stage;
      const late = messages.at(-1);
      const original = await evidence(pool);
      for (const sendCommit of [false, true]) {
        const gate = recoveryGate(target);
        const probe = async () =>
          assert.deepEqual(await redeliver(gate, late, 503), { unavailable: true });
        const fault = interrupt(t, pool, target, sendCommit, probe);
        await assert.rejects(
          catchUp(stage, gate, target, await archive.read(), fault),
          /Connection terminated unexpectedly/,
        );
        await probe();
        if (!sendCommit) {
          assert.deepEqual(await contents(pool), base.manifest.hashes);
          const rolledBack = await evidence(pool);
          assert.deepEqual(rolledBack, original);
          observe('disconnect/before-commit', counts(rolledBack));
        } else {
          assert.deepEqual(await contents(pool), target.hashes);
          await checkRows('disconnect/after-commit', pool, messages, deleted, 82, 1);
        }
      }
      const gate = recoveryGate(target);
      const committed = await evidence(pool);
      const copies = (await archive.read()).reverse();
      const replay = await catchUp(stage, gate, target, copies);
      assert.deepEqual(replay, {
        applied: false,
        live: 80,
        retired: 21,
      });
      observe('disconnect/retry', replay);
      assert.deepEqual(await evidence(pool), committed);
      // The last post-backup message is held until all its peers have been redelivered.
      const early = messages.slice(0, -1).reverse();
      let retired = 0,
        accepted = 0,
        duplicates = 0;
      for (const group of [early, [late]]) {
        if (group[0] === late) await delay(250);
        for (const message of group) {
          for (const copy of [message, message, replace(message)]) {
            const result = await redeliver(gate, copy);
            assert.equal(result.writes, 0);
            if (deleted.has(id(message))) {
              assert.equal(result.retired, true);
              retired++;
            } else if (copy.messageId === message.messageId) {
              assert.equal(result.receipt.kind, 'duplicate');
              assert.equal(result.claims, 0);
              duplicates++;
            } else {
              assert.equal(result.receipt.kind, 'accepted');
              assert.equal(result.claims, 1);
              accepted++;
            }
          }
        }
      }
      assert.deepEqual(
        { retired, accepted, duplicates },
        { retired: 63, accepted: 81, duplicates: 162 },
      );
      const conflict = replace(late);
      conflict.payload = { ...late.payload, role: 'member' };
      const rejected = await redeliver(gate, conflict, 409);
      assert.equal(rejected.conflict, 'EFFECT_CONFLICT');
      observe('late/retries', { retired, accepted, duplicates, conflict: rejected.conflict });
      await checkRows('late/final', pool, messages, deleted, 82, 82);
      const final = await contents(pool);
      assert.equal(final.member_history, target.hashes.member_history);
      assert.equal(final.effect_receipts, target.hashes.effect_receipts);
      assert.deepEqual(await evidence(pool), { ...committed, inbox: 163 });
      t.diagnostic(
        '306 HTTP retries, 63 retired copies suppressed, 81 new inbox IDs, history writes=0, missing=0',
      );
    },
  );
  await sender.check();
});
