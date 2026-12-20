import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { deliver, redeliver } from './delivery-http.mjs';
import { sender } from './delivery.mjs';
import { checkFirst, eraseOriginals, evidence, receiptReceiver } from './receipt-fixture.mjs';
import { checkpoint, contents, mix, rebuildFromInbox, recoveryGate, restore } from './restore.mjs';
import { checkpoints } from './frozen/checkpoints.mjs';

const observe = checkpoints('restore');

// History, effect receipt, completed Inbox. Expected history counts for independent retries.
const matrix = [
  ['000', 1, 1],
  ['001', 0, 1],
  ['010', 0, 0],
  ['011', 0, 0],
  ['100', 2, 2],
  ['101', 1, 2],
  ['110', 1, 1],
  ['111', 1, 1],
];

async function mixed(t, before, after, bits) {
  const inbox = await receiptReceiver(t);
  const expected = await mix(inbox.pool, before, after, bits);
  assert.deepEqual(await contents(inbox.pool), expected);
  const state = await evidence(inbox.pool);
  assert.equal([state.history, state.receipts.length, state.inbox].join(''), bits);
  // COPY fires the test trigger. Measure all later inserts relative to this baseline.
  assert.equal(state.applied, state.history);
  return inbox;
}

async function blocked(op, gate, stage, message) {
  const original = await contents(stage.pool);
  await assert.rejects(gate.promote(stage), /Unverified recovery point/);
  const result = await redeliver(gate, message, 503);
  assert.deepEqual(result, { unavailable: true });
  assert.deepEqual(await contents(stage.pool), original);
  const state = await evidence(stage.pool);
  observe(op + '/blocked', {
    unavailable: result.unavailable,
    history: state.history,
    receipts: state.receipts.length,
    inbox: state.inbox,
  });
}

async function checkRetries(op, gate, stage, message, retained = true) {
  const initial = await evidence(stage.pool);
  const hashes = await contents(stage.pool);
  assert.equal(initial.receipts.length, 1);
  assert.equal(initial.history, Number(retained));
  assert.equal(initial.applied, initial.history);
  assert.equal(initial.inbox, initial.history);
  const same = await redeliver(gate, message);
  assert.equal(same.receipt.kind, retained ? 'duplicate' : 'accepted');
  assert.equal(same.claims, Number(!retained));
  assert.equal(same.writes, 0);
  const replacement = await redeliver(gate, { ...message, messageId: randomUUID() });
  assert.equal(replacement.receipt.kind, 'accepted');
  assert.equal(replacement.claims, 1);
  assert.equal(replacement.writes, 0);
  assert.deepEqual(await evidence(stage.pool), { ...initial, inbox: 2 });

  const changed = {
    ...message,
    messageId: randomUUID(),
    payload: { ...message.payload, role: 'member' },
  };
  const rejected = await gate.receive(changed, false);
  assert.equal(rejected.writes, 0);
  assert.equal(stage.rejections.get(rejected.receipt.id), 'EFFECT_CONFLICT');
  assert.equal(rejected.rows.find((row) => row.id === rejected.receipt.id).status, 'DEAD');
  const final = await evidence(stage.pool);
  assert.deepEqual(final, { ...initial, inbox: 3 });
  observe(op + '/retries', {
    same: same.receipt.kind,
    replacement: replacement.receipt.kind,
    writes: same.writes + replacement.writes + rejected.writes,
    conflict: stage.rejections.get(rejected.receipt.id),
    history: final.history,
    inbox: final.inbox,
  });
  assert.equal((await contents(stage.pool)).member_history, hashes.member_history);
}

test('P08-11 PostgreSQL logical backup and receiver recovery', async (t) => {
  const outbox = await sender(t);
  const source = await receiptReceiver(t);
  const before = await checkpoint(source.pool);
  const first = await deliver(outbox, source, 'ack');
  const { message } = first;
  const committed = await checkFirst(source, message, first.receipt.id);
  await outbox.check('SENT', 0);
  const after = await checkpoint(source.pool);
  await eraseOriginals(source, committed);
  const retired = await checkpoint(source.pool);
  const target = after.manifest;
  t.diagnostic(
    `pg_dump bytes before=${before.archive.length} after=${after.archive.length} retired=${retired.archive.length}`,
  );

  for (const [bits, same, replacement] of matrix) {
    for (const newId of [false, true]) {
      await t.test(`control ${bits} with ${newId ? 'new' : 'same'} ID`, async (t) => {
        const stage = await mixed(t, before, after, bits);
        const initial = await evidence(stage.pool);
        if (bits === '000' && !newId) {
          // A stale backup passes its own manifest. An independent target is essential.
          await recoveryGate(before.manifest).promote(stage);
          let published = 0;
          await outbox.poll(() => published++);
          assert.equal(published, 0);
          const { history } = await evidence(stage.pool);
          assert.equal(history, 0);
          observe('stale/poll', { published, history });
          t.diagnostic(
            'old backup matched old manifest, SENT poll published=0, history=0 before explicit replay',
          );
        }
        const copy = newId ? { ...message, messageId: randomUUID() } : message;
        const result = await redeliver(stage, copy);
        const final = await evidence(stage.pool);
        const expected = newId ? replacement : same;
        assert.equal(result.claims, newId ? 1 : 1 - initial.inbox);
        assert.equal(result.writes, expected - initial.history);
        assert.equal(final.applied - initial.applied, result.writes);
        assert.equal(final.history, expected);
        observe('control/' + bits + (newId ? '/new' : '/same'), {
          claims: result.claims,
          writes: result.writes,
          history: final.history,
        });
        assert.equal(result.rows.find((row) => row.id === result.receipt.id).status, 'COMPLETED');
        t.diagnostic(
          `HTTP 204, history=${final.history}, writes=${result.writes}, ${['omission', 'one', 'duplicate'][expected]}`,
        );
      });
    }

    await t.test(`recover ${bits} to the committed point`, async (t) => {
      const gate = recoveryGate(target);
      let stage = await mixed(t, before, after, bits);
      if (bits !== '111') {
        await blocked('recover/' + bits, gate, stage, message);
        stage = await receiptReceiver(t);
        await restore(stage.pool, target, after.archive);
      }
      await gate.promote(stage);
      await checkRetries('recover/' + bits, gate, stage, message);
      t.diagnostic(
        `initial=${bits}, rebuilt=${bits !== '111'}, history=1, retry writes=0, conflict=DEAD`,
      );
    });
  }

  for (const bits of ['001', '011', '101']) {
    await t.test(
      'reconstruct ' + bits + ' from a verified completion without the full archive',
      async (t) => {
        const stage = await mixed(t, before, after, bits);
        const gate = recoveryGate(target);
        await blocked('rebuild/' + bits, gate, stage, message);
        const initial = await evidence(stage.pool);
        await rebuildFromInbox(stage.pool, target);
        const repaired = await evidence(stage.pool);
        if (bits[0] === '1') assert.equal(repaired.writer, initial.writer);
        if (bits[1] === '1') assert.deepEqual(repaired.receipts, initial.receipts);
        if (bits === '001') assert.equal(repaired.receipts[0].writer, repaired.writer);
        await rebuildFromInbox(stage.pool, target);
        assert.deepEqual(await evidence(stage.pool), repaired);
        await gate.promote(stage);
        await checkRetries('rebuild/' + bits, gate, stage, message);
      },
    );
  }

  await t.test('a conflicting receipt rolls back reconstruction of missing history', async (t) => {
    const stage = await mixed(t, before, after, '011');
    await stage.pool.query("UPDATE effect_receipts SET fingerprint=decode(repeat('00',32),'hex')");
    const original = await evidence(stage.pool);
    await assert.rejects(rebuildFromInbox(stage.pool, target), /does not match recovery point/);
    assert.deepEqual(await evidence(stage.pool), original);
    await blocked('conflicting-receipt', recoveryGate(target), stage, message);
  });

  await t.test('only one verified database can open for traffic', async (t) => {
    const stages = [await receiptReceiver(t), await receiptReceiver(t)];
    const gate = recoveryGate(target);
    for (const stage of stages) await restore(stage.pool, target, after.archive);
    const results = await Promise.allSettled(stages.map((stage) => gate.promote(stage)));
    const winner = results.findIndex((r) => r.status === 'fulfilled');
    assert.notEqual(winner, -1);
    assert.equal(results[1 - winner].reason.message, 'Receiver already open');
    observe('competing/promotions', {
      opened: results.filter((r) => r.status === 'fulfilled').length,
      rejected: results[1 - winner].reason.message,
    });
    await checkRetries('competing', gate, stages[winner], message);
    assert.deepEqual(await contents(stages[1 - winner].pool), target.hashes);
  });

  await t.test('receipt alone is valid only at the intentional cleanup point', async (t) => {
    const stage = await receiptReceiver(t);
    await restore(stage.pool, retired.manifest, retired.archive);
    const split = await mixed(t, before, after, '010');
    assert.deepEqual(await contents(stage.pool), await contents(split.pool));
    await assert.rejects(rebuildFromInbox(split.pool, target), /Unverified Inbox/);
    await assert.rejects(
      rebuildFromInbox(stage.pool, retired.manifest),
      /one recoverable completion/,
    );
    await blocked('retired-at-commit', recoveryGate(target), stage, message);
    const gate = recoveryGate(retired.manifest);
    const obsolete = await mixed(t, before, after, '111');
    await blocked('obsolete-at-retirement', gate, obsolete, message);
    await gate.promote(stage);
    await checkRetries('retired', gate, stage, message, false);
  });

  await t.test(
    'missing target or missing, stale or altered archive keeps traffic closed',
    async (t) => {
      const stage = await receiptReceiver(t);
      const gate = recoveryGate(target);
      for (const [label, archive] of [
        ['missing', undefined],
        ['stale', before.archive],
        ['altered', after.archive.subarray(1)],
      ]) {
        await assert.rejects(restore(stage.pool, target, archive), /mismatched recovery archive/);
        await blocked('archive/' + label, gate, stage, message);
      }
      assert.deepEqual(await contents(stage.pool), before.manifest.hashes);
      await restore(stage.pool, target, after.archive);
      await blocked('missing-target', recoveryGate(undefined), stage, message);
    },
  );

  for (const [table, change] of [
    ['member_history', "role='member'"],
    ['effect_receipts', "fingerprint=decode(repeat('00',32),'hex')"],
    ['nestarc_inbox', 'message_id=gen_random_uuid()::text'],
  ]) {
    await t.test('detect changed ' + table + ' with unchanged counts', async (t) => {
      const stage = await receiptReceiver(t);
      await restore(stage.pool, target, after.archive);
      assert.equal((await stage.pool.query(`UPDATE ${table} SET ${change}`)).rowCount, 1);
      if (table === 'nestarc_inbox') {
        await assert.rejects(rebuildFromInbox(stage.pool, target), /Unverified Inbox/);
      }
      await blocked('changed/' + table, recoveryGate(target), stage, message);
    });
  }

  await t.test('a failure at restore commit rolls back all three COPY operations', async (t) => {
    const stage = await receiptReceiver(t);
    const gate = recoveryGate(target);
    await stage.pool.query(`
      CREATE FUNCTION fail_restore() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT FROM public.effect_receipts)
           AND EXISTS (SELECT FROM public.nestarc_inbox WHERE status='COMPLETED')
           AND EXISTS (SELECT FROM public.member_history) THEN
          RAISE EXCEPTION 'P08_RESTORE_FAILURE';
        END IF;
        RETURN NEW;
      END $$;
      CREATE CONSTRAINT TRIGGER at_commit AFTER INSERT ON member_history
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_restore()`);
    await assert.rejects(
      restore(stage.pool, target, after.archive),
      (error) => error.status !== 0 && error.stderr?.toString().includes('P08_RESTORE_FAILURE'),
    );
    assert.deepEqual(await contents(stage.pool), before.manifest.hashes);
    assert.equal((await evidence(stage.pool)).applied, 0);
    await blocked('restore-failure', gate, stage, message);
    await stage.pool.query('DROP TRIGGER at_commit ON member_history');
    await restore(stage.pool, target, after.archive);
    await gate.promote(stage);
    await checkRetries('restore-failure', gate, stage, message);
  });

  await outbox.replay();
  await outbox.check('SENT', 0);
});
