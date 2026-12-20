import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { catchUp } from './catchup.mjs';
import { redeliver } from './delivery-http.mjs';
import { entries, onArchive } from './durable-archive.mjs';
import { evidence, receiptReceiver } from './receipt-fixture.mjs';
import { recoveryGate, restore } from './restore.mjs';

const observe = checkpoints('durable-restore');

test('P08-13 recover solely from restarted server B', async (t) => {
  assert.equal(process.env.P08_ARCHIVE_URL, undefined);
  const recovered = new Map();
  const metadata = await onArchive(async (db) => {
    const {
      rows: [info],
    } = await db.query(
      'SELECT system_identifier,pg_postmaster_start_time()::text AS started FROM pg_control_system()',
    );
    const { rows } = await db.query('SELECT * FROM recovery_points ORDER BY stream');
    assert.equal(rows.length, 8);
    for (const { stream, archive, target } of rows) {
      const stage = await receiptReceiver(t);
      const gate = recoveryGate(target);
      await restore(stage.pool, target.base, archive);
      const archived = await entries(db, stream);
      const result = await catchUp(stage, gate, target, archived);
      assert.equal(result.live, target.end);
      const state = await evidence(stage.pool);
      assert.equal(state.applied, result.live);
      assert.equal(state.history, result.live);
      assert.equal(state.inbox, result.live);
      assert.equal(state.receipts.length, result.live);
      const { rows: history } = await stage.pool
        .query(`SELECT h.action_id,h.tenant_id,h.message_id,h.member_id,h.role
        FROM member_history h JOIN nestarc_inbox i ON i.id=h.inbox_id AND i.status='COMPLETED'
        JOIN effect_receipts r ON r.tenant_id=h.tenant_id AND r.action_id=h.action_id`);
      const keys = new Map(history.map((row) => [row.action_id, row]));
      assert.equal(keys.size, result.live);
      recovered.set(stream, { stage, gate, keys, state });
    }
    return info;
  });

  // Only now read the caller's observations. They never supply recovery data.
  const { remote, observations } = JSON.parse(readFileSync(process.env.P08_OBSERVATIONS, 'utf8'));
  assert.equal(metadata.system_identifier, remote.system_identifier);
  assert.notEqual(metadata.started, remote.started);
  assert.deepEqual(new Set(recovered.keys()), new Set(observations.map((r) => r.stream)));
  observe('restarted archive', {
    streams: recovered.size,
    restarted: metadata.started !== remote.started,
  });
  let confirmed = 0,
    protectedCount = 0,
    unconfirmed = 0;
  for (const stream of [...recovered.keys()].sort()) {
    const { stage, gate, keys, state } = recovered.get(stream);
    const trace = observations.filter((r) => r.stream === stream);
    const ack = new Set(
      trace.filter((r) => r.response === 204).map((r) => r.message.payload.actionId),
    );
    const requests = new Map(trace.map((r) => [r.message.payload.actionId, r.message]));
    const missing = [...ack].filter((id) => !keys.has(id));
    const unknown = [...keys.keys()].filter((id) => !ack.has(id));
    assert.equal(missing.length, stream === 'local' ? 2 : 0);
    assert.equal(unknown.length, stream === 'http-loss' ? 1 : 0);
    for (const [id, row] of keys) {
      const message = requests.get(id);
      assert.deepEqual(row, {
        action_id: id,
        tenant_id: message.scope.id,
        message_id: message.messageId,
        member_id: message.payload.memberId,
        role: message.payload.role,
      });
    }
    if (stream === 'confirmed') {
      assert.equal(requests.size, 101);
      assert.equal(keys.size, 100);
      assert.equal(ack.size, 100);
    }
    if (stream === 'http-loss') {
      assert.equal(ack.size, 0);
      assert.equal(trace[0].response, '204 → ECONNRESET');
    }
    if (stream !== 'local') {
      confirmed += ack.size;
      protectedCount += keys.size;
      unconfirmed += unknown.length;
    }
    // Retry an archived message on the new receiver, including the lost HTTP response.
    const first = requests.get(keys.keys().next().value);
    const same = await redeliver(gate, first);
    const next = await redeliver(gate, { ...first, messageId: randomUUID() });
    assert.equal(same.receipt.kind, 'duplicate');
    assert.equal(next.receipt.kind, 'accepted');
    assert.equal(same.writes + next.writes, 0);
    assert.deepEqual(await evidence(stage.pool), { ...state, inbox: state.inbox + 1 });
    observe(stream + '/recovered and retried', {
      acknowledged: ack.size,
      recovered: keys.size,
      missing: missing.length,
      unknown: unknown.length,
      retries: [same.receipt.kind, next.receipt.kind],
      writes: same.writes + next.writes,
    });
    t.diagnostic(
      `${stream}: observed 204=${ack.size}, recovered=${keys.size}, missing=${missing.length}, recovered without ACK=${unknown.length}`,
    );
  }
  assert.deepEqual(
    { confirmed, protectedCount, unconfirmed },
    { confirmed: 105, protectedCount: 106, unconfirmed: 1 },
  );
  observe('protected totals', { confirmed, protectedCount, unconfirmed });
  t.diagnostic('protected: observed 204=105, recovered=106, missing=0, recovered without ACK=1');
});
