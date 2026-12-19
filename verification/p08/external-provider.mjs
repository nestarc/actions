import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { onArchive } from './durable-archive.mjs';
import { post } from './external-post.mjs';

export async function installProvider() {
  await onArchive((db) =>
    db.query(`
    CREATE SCHEMA provider;
    CREATE TABLE provider.receipts (
      reference text PRIMARY KEY, kind text NOT NULL, payload jsonb NOT NULL,
      result uuid NOT NULL UNIQUE
    );
    -- The effect log itself allows multiple debits, mail acceptances or
    -- mutations per business reference so duplicate applications are observable.
    CREATE TABLE provider.effects (
      result uuid PRIMARY KEY, reference text NOT NULL,
      kind text NOT NULL, payload jsonb NOT NULL
    );
    CREATE TABLE provider.charges (customer text, cents integer, currency text);
    CREATE TABLE provider.mail_queue (recipient text, template text, role text);
    CREATE TABLE provider.licenses (resource text PRIMARY KEY, seats integer NOT NULL)`),
  );
}

// Inspect the provider's actual business tables separately from its key and
// result records. There is a distinct fixture member for each schedule.
export async function checkBusiness({ kind, payload }, count) {
  await onArchive(async (db) => {
    if (kind === 'payment') {
      const { rows } = await db.query(
        'SELECT cents,currency FROM provider.charges WHERE customer=$1',
        [payload.customer],
      );
      assert.deepEqual(
        rows,
        Array(count).fill({ cents: payload.cents, currency: payload.currency }),
      );
    } else if (kind === 'email') {
      const { rows } = await db.query(
        'SELECT template,role FROM provider.mail_queue WHERE recipient=$1',
        [payload.to],
      );
      assert.deepEqual(rows, Array(count).fill({ template: payload.template, role: payload.role }));
    } else {
      assert.equal(kind, 'api');
      const { rows } = await db.query('SELECT seats FROM provider.licenses WHERE resource=$1', [
        payload.resource,
      ]);
      assert.deepEqual(rows, count ? [{ seats: count * payload.count }] : []);
    }
  });
}

export function changed(job) {
  const patch = { payment: { cents: 2500 }, email: { template: 'other' }, api: { count: 3 } };
  return { ...job, payload: { ...job.payload, ...patch[job.kind] } };
}

export function effects(reference) {
  return onArchive(
    async (db) =>
      (
        await db.query(
          'SELECT result,kind,payload FROM provider.effects WHERE reference=$1 ORDER BY result',
          [reference],
        )
      ).rows,
  );
}

// Hold the first reservation open until the other request backends really
// contend for its unique key. No reliance on a fixed scheduling delay.
async function waitForContenders(db, count) {
  const deadline = performance.now() + 6000;
  do {
    await db.query('SELECT pg_stat_clear_snapshot()');
    const { rowCount } = await db.query(`
      SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock'
        AND query LIKE 'INSERT INTO provider.receipts%'
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
    if (rowCount === count) return;
    await delay(15);
  } while (performance.now() < deadline);
  assert.fail('Concurrent provider requests did not overlap');
}

// Only the provider transaction can atomically protect its own side effect.
// Legacy requests carry an audit reference but make no unique reservation.
async function apply(reference, kind, payload, keyed, contenders) {
  return onArchive(async (db) => {
    await db.query('BEGIN');
    const result = randomUUID();
    const args = [reference, kind, payload, result];
    if (keyed) {
      const claim = await db.query(
        'INSERT INTO provider.receipts VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        args,
      );
      if (!claim.rowCount) {
        const {
          rows: [prior],
        } = await db.query(
          'SELECT result, kind=$2 AND payload=$3::jsonb AS matches FROM provider.receipts WHERE reference=$1',
          args.slice(0, 3),
        );
        await db.query('COMMIT');
        return prior.matches
          ? { status: 200, body: prior.result }
          : { status: 409, body: 'CONTENT_CONFLICT' };
      }
      if (contenders) await waitForContenders(db, contenders);
    }
    await db.query(
      'INSERT INTO provider.effects (reference,kind,payload,result) VALUES ($1,$2,$3,$4)',
      args,
    );
    if (kind === 'payment') {
      await db.query('INSERT INTO provider.charges VALUES ($1,$2,$3)', [
        payload.customer,
        payload.cents,
        payload.currency,
      ]);
    } else if (kind === 'email') {
      await db.query('INSERT INTO provider.mail_queue VALUES ($1,$2,$3)', [
        payload.to,
        payload.template,
        payload.role,
      ]);
    } else {
      assert.equal(kind, 'api');
      await db.query(
        `
        INSERT INTO provider.licenses AS l VALUES ($1,$2)
        ON CONFLICT (resource) DO UPDATE SET seats=l.seats+excluded.seats`,
        [payload.resource, payload.count],
      );
    }
    await db.query('COMMIT');
    return { status: 201, body: result };
  });
}

// Faults are scheduled by the test harness. The endpoint sees only the HTTP
// request, never the dispatch database. All financial and mail data are fixtures.
export async function send(job, mode = 'normal') {
  const copies = mode === 'race' ? 8 : 1;
  const transports = new Set();
  let child, exited, failure, observed, workerReply;
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      const reference = req.headers['x-reference'];
      const key = req.headers['idempotency-key'];
      const kind = req.url.slice(1);
      assert.equal(reference, job.reference);
      assert.equal(kind, job.kind);
      assert.equal(key, job.policy === 'keyed' ? reference : undefined);
      assert.deepEqual(payload, job.payload);
      transports.add(req.headers['x-transport-id']);
      if (mode === 'before') return res.destroy();
      const response = await apply(reference, kind, payload, !!key, copies - 1);
      if (mode === 'after' || mode === 'kill') {
        // An independent PostgreSQL connection must see the committed effect
        // before cutting the connection or killing the HTTP sender.
        assert.equal(response.status, 201);
        assert.deepEqual(await effects(reference), [{ result: response.body, kind, payload }]);
        observed = response.body;
        if (mode === 'kill') assert.equal(child.kill('SIGKILL'), true);
        else res.destroy();
        return;
      }
      res.writeHead(response.status).end(response.body);
    } catch (error) {
      failure ??= error;
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    if (mode === 'kill') {
      child = fork(new URL('./external-post.mjs', import.meta.url), ['--deliver-once'], {
        env: {},
        execArgv: [],
      });
      exited = once(child, 'exit');
      child.on('message', (message) => {
        workerReply = message;
      });
      child.send({ port, job });
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      assert.equal(workerReply, undefined);
    } else if (mode === 'after' || mode === 'before') {
      await assert.rejects(post(port, job), { code: 'ECONNRESET' });
    } else {
      const responses = await Promise.all(Array.from({ length: copies }, () => post(port, job)));
      if (copies > 1) {
        assert.equal(responses.filter((r) => r.status === 201).length, 1);
        assert.equal(responses.filter((r) => r.status === 200).length, copies - 1);
        assert.equal(new Set(responses.map((r) => r.body)).size, 1);
      }
      return responses[0];
    }
    assert.equal(Boolean(observed), mode !== 'before');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (failure) throw failure;
    assert.equal(transports.size, copies);
    assert.ok(!transports.has(undefined));
  }
}
