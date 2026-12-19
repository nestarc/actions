import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { testDatabaseUrl } from '../../test/postgres/fixture.cjs';
import { batchSender } from './batch-sender.mjs';
import { disconnect } from './catchup-faults.mjs';
import { deliver, redeliver } from './delivery-http.mjs';
import { sender } from './delivery.mjs';
import {
  archiveName,
  confirmedReceiver,
  entries,
  initialize,
  installArchive,
  onArchive,
  publish,
  snapshot,
} from './durable-archive.mjs';
import { capture, digest } from './journal.mjs';
import { receiptReceiver, evidence } from './receipt-fixture.mjs';
import { checkpoint } from './restore.mjs';

const observations = [];

async function setup(t, stream) {
  const source = await receiptReceiver(t);
  const base = await checkpoint(source.pool);
  await capture(source.pool);
  await initialize(stream, base);
  return { source, base, receiver: (commit) => confirmedReceiver(source, stream, base, commit) };
}

async function attempt(stream, outbox, receiver, mode = 'ack') {
  const result = await deliver(outbox, receiver, mode);
  observations.push({ stream, message: result.message, response: result.response });
  return result;
}

// Only the database created by this test on B refuses new connections. The
// independent admin connection stays available to end the outage.
async function offline(run) {
  await onArchive(async (admin) => {
    await admin.query('ALTER DATABASE ' + archiveName + ' WITH ALLOW_CONNECTIONS false');
    try {
      await run();
    } finally {
      await admin.query('ALTER DATABASE ' + archiveName + ' WITH ALLOW_CONNECTIONS true');
    }
  }, true);
}

async function count(stream) {
  return onArchive(async (db) => (await entries(db, stream)).length);
}

async function blockedBy(db) {
  const deadline = performance.now() + 2500;
  while (performance.now() < deadline) {
    await db.query('SELECT pg_stat_clear_snapshot()');
    const { rows } = await db.query(`SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
        AND wait_event_type='Lock' AND query LIKE 'SELECT target FROM recovery_points%'`);
    if (rows.length === 1) return rows[0].pid;
    await delay(10);
  }
  assert.fail('No blocked journal publisher');
}

test('P08-13 record caller-visible responses before losing A', async (t) => {
  const local = new Client({ connectionString: testDatabaseUrl() });
  await local.connect();
  let sourceId;
  try {
    sourceId = (await local.query('SELECT system_identifier FROM pg_control_system()')).rows[0]
      .system_identifier;
  } finally {
    await local.end();
  }
  assert.ok(process.env.P08_ARCHIVE_URL);
  const remote = await onArchive(async (db) => {
    const {
      rows: [info],
    } = await db.query(`SELECT system_identifier,pg_postmaster_start_time()::text AS started,
      current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS sync,
      current_setting('server_version') AS version FROM pg_control_system()`);
    assert.notEqual(info.system_identifier, sourceId);
    assert.equal(info.fsync, 'on');
    assert.equal(info.sync, 'on');
    await db.query('CREATE DATABASE ' + archiveName + ' TEMPLATE template0');
    return info;
  }, true);
  await onArchive(installArchive);
  t.diagnostic(
    `PostgreSQL ${remote.version}, distinct system IDs A=${sourceId} B=${remote.system_identifier}, fsync=on, synchronous_commit=on`,
  );

  for (const stream of ['local', 'confirmed']) {
    await t.test(stream + ' acknowledgements with a delayed tail', async (t) => {
      const { source, base, receiver } = await setup(t, stream);
      const outbox = await batchSender(t);
      const strict = receiver();
      const localOnly = stream === 'local';
      let n = 0,
        earlier;
      await outbox.send(localOnly ? 5 : 100, async (message) => {
        const result = await redeliver(localOnly ? source : strict, message);
        assert.equal(result.writes, 1);
        observations.push({ stream, message, response: 204 });
        n++;
        if (n === 3) {
          earlier = await snapshot(source.pool, base.manifest);
          if (localOnly) await publish(stream, earlier);
        }
      });
      await outbox.check();
      if (localOnly) {
        assert.equal(await count(stream), 3);
        t.diagnostic('local HTTP 204=5, archive end=3, unreplicated tail=2');
        return;
      }
      await assert.rejects(publish(stream, earlier), /Stale recovery point/);
      const complete = await snapshot(source.pool, base.manifest);
      const missing = complete.rows.filter((r) => r.seq !== 42);
      assert.throws(() => publish(stream, { ...complete, rows: missing }), /Incomplete journal/);
      // Even a self-consistent snapshot cannot replace previously committed bytes.
      const changed = structuredClone(complete);
      changed.rows[0].body = changed.rows[0].body.replace('admin', 'member');
      changed.target.digest = digest(changed.target.base, changed.rows);
      assert.notEqual(changed.target.digest, complete.target.digest);
      await assert.rejects(publish(stream, changed), /Conflicting recovery point/);
      const stored = await onArchive((db) => entries(db, stream));
      assert.deepEqual(stored, complete.rows);
      const tail = await sender(t);
      await offline(async () => {
        const result = await attempt(stream, tail, strict, 'unavailable');
        assert.equal(result.reason, '55000');
        assert.equal(result.writes, 1);
        await tail.check('PENDING', 1, 'HTTP 503');
      });
      assert.equal((await evidence(source.pool)).applied, 101);
      assert.equal(await count(stream), 100);
      t.diagnostic('confirmed HTTP 204=100, local commits=101, last HTTP 503, archive end=100');
    });
  }

  await t.test('archive offline even when local Inbox already completed', async (t) => {
    const stream = 'outage';
    const { source, receiver } = await setup(t, stream);
    const outbox = await sender(t);
    await offline(async () => {
      for (const retries of [1, 2]) {
        const result = await attempt(stream, outbox, receiver(), 'unavailable');
        assert.equal(result.reason, '55000');
        assert.equal(result.writes, Number(retries === 1));
        assert.equal(result.receipt.kind, retries === 1 ? 'accepted' : 'duplicate');
        await outbox.check('PENDING', retries, 'HTTP 503');
      }
    });
    assert.equal(await count(stream), 0);
    const retry = await attempt(stream, outbox, receiver());
    assert.equal(retry.writes, 0);
    assert.equal((await evidence(source.pool)).applied, 1);
    assert.equal(await count(stream), 1);
    await outbox.check('SENT', 2, 'HTTP 503');
  });

  for (const timeout of [false, true]) {
    const stream = timeout ? 'timeout' : 'lag';
    await t.test('archive lock ' + stream + ' blocks acknowledgement', async (t) => {
      const { source, receiver } = await setup(t, stream);
      const outbox = await sender(t);
      await onArchive(async (db) => {
        await db.query('BEGIN');
        await db.query('SELECT target FROM recovery_points WHERE stream=$1 FOR UPDATE', [stream]);
        let settled = false;
        const pending = attempt(stream, outbox, receiver(), timeout ? 'unavailable' : 'ack');
        pending.then(
          () => (settled = true),
          () => (settled = true),
        );
        try {
          const pid = await blockedBy(db);
          assert.equal(settled, false);
          assert.equal((await evidence(source.pool)).applied, 1);
          assert.equal((await entries(db, stream)).length, 0);
          t.diagnostic(
            `archive publisher ${pid} blocked on ${db.processID}, local=1 archive=0 HTTP pending`,
          );
          if (timeout) {
            const result = await pending;
            assert.equal(result.reason, '55P03');
            await outbox.check('PENDING', 1, 'HTTP 503');
          }
        } finally {
          await db.query('ROLLBACK');
          await pending;
        }
      });
      if (timeout) assert.equal((await attempt(stream, outbox, receiver())).writes, 0);
      assert.equal(await count(stream), 1);
      await outbox.check('SENT', Number(timeout), timeout ? 'HTTP 503' : null);
    });
  }

  for (const sendCommit of [false, true]) {
    const stream = sendCommit ? 'remote-commit' : 'remote-abort';
    await t.test(stream + ' disconnect requires a checked retry', async (t) => {
      const { source, receiver } = await setup(t, stream);
      const outbox = await sender(t);
      const cut = async (db) =>
        onArchive((observer) =>
          disconnect(t, db, observer, sendCommit, 'archive', async () =>
            assert.equal((await entries(observer, stream)).length, 1),
          ),
        );
      const lost = await attempt(stream, outbox, receiver(cut), 'unavailable');
      assert.equal(lost.reason, 'Connection terminated unexpectedly');
      await outbox.check('PENDING', 1, 'HTTP 503');
      assert.equal(await count(stream), Number(sendCommit));
      const retry = await attempt(stream, outbox, receiver());
      assert.equal(retry.writes, 0);
      assert.equal((await evidence(source.pool)).applied, 1);
      assert.equal(await count(stream), 1);
      await outbox.check('SENT', 1, 'HTTP 503');
    });
  }

  await t.test('HTTP reply lost after both commits, no retry before loss', async (t) => {
    const stream = 'http-loss';
    const { receiver } = await setup(t, stream);
    const outbox = await sender(t);
    const lost = await attempt(stream, outbox, receiver(), 'drop');
    assert.equal(lost.response, '204 → ECONNRESET');
    await outbox.check('PENDING', 1, lost.error);
    assert.equal(await count(stream), 1);
  });

  // The next process uses these observations only after rebuilding from B.
  writeFileSync(process.env.P08_OBSERVATIONS, JSON.stringify({ remote, observations }), {
    flag: 'wx',
    mode: 0o600,
  });
});
