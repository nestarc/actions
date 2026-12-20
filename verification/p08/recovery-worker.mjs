// One execute call in a new process and pool. Only the parent may release
// the commit barrier or kill this worker. Never accept a database URL via argv.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ActionError, ActionsService } from '@nestarc/actions';
import { PostgresActionStore } from '@nestarc/actions/postgres';
import { RoleChange } from '../../examples/role-change.cjs';
import { actor, runtimePool } from '../../tests/postgres/fixture.cjs';
import { buildCandidate } from './candidate.mjs';

const [schema, actionId, mode] = process.argv.slice(2);
assert.ok(process.send && process.connected);
assert.ok(['role', 'outbox', 'beforeCommit', 'lostAck', 'retry'].includes(mode));
// A parent-side fork timeout cannot clean up a child if its parent dies.
setTimeout(() => process.exit(2), 20000).unref();
const pool = runtimePool(schema);
let backend;
let discarded = false;
let connectionError;
let completions = 0;
let calls = 0;
pool.on('acquire', (client) => {
  backend = client.processID;
});

async function snapshot(client) {
  const { rows } = await client.query(
    `SELECT pg_current_xact_id()::text AS xid, a.state, a.result, m.role, m.version,
            (SELECT count(*)::int FROM demo_outbox WHERE tenant_id=$1 AND action_id=$2) AS outbox,
            (SELECT count(*)::int FROM nestarc_action_events
              WHERE tenant_id=$1 AND action_id=$2 AND state='executed') AS executions
       FROM nestarc_actions a JOIN demo_members m
         ON a.tenant_id=m.tenant_id AND a.input->>'memberId'=m.member_id
      WHERE a.tenant_id=$1 AND a.action_id=$2`,
    [actor.tenantId, actionId],
  );
  assert.equal(rows.length, 1);
  return rows[0];
}

async function interrupt(client) {
  const staged = await snapshot(client);
  const command = once(process, 'message');
  if (mode !== 'lostAck') {
    process.send({ mode, backend, staged });
    await command;
    assert.fail('The parent must terminate the blocked worker');
  }

  // The pg driver has processed the last statement. Stop its socket from
  // delivering any more input, but allow the real COMMIT to reach PostgreSQL.
  const { connection } = client;
  const socket = connection.stream;
  socket.pause();
  client.on('error', (error) => {
    connectionError = error.message;
  });
  connection.on('commandComplete', () => completions++);
  connection.on('readyForQuery', () => completions++);
  let settled = false;
  const pending = client.query('COMMIT');
  const mark = () => {
    settled = true;
  };
  pending.then(mark, mark);
  process.send({ mode, backend, staged });
  // The parent observes this exact transaction committed on another session.
  const [message] = await command;
  assert.equal(message, 'disconnect');
  assert.ok(socket.isPaused() && !socket.destroyed);
  assert.equal(client.getTransactionStatus(), 'T');
  assert.equal(completions, 0);
  assert.equal(settled, false);
  socket.destroy();
  return pending;
}

const faultPool = {
  async connect() {
    const client = await pool.connect();
    return {
      async query(sql, values) {
        if (sql === 'COMMIT' && (mode === 'beforeCommit' || mode === 'lostAck')) {
          return interrupt(client);
        }
        const response = await client.query(sql, values);
        if (
          (mode === 'role' && sql.startsWith('UPDATE demo_members ')) ||
          (mode === 'outbox' && sql.startsWith('INSERT INTO demo_outbox '))
        ) {
          assert.equal(response.rowCount, 1);
          return interrupt(client);
        }
        return response;
      },
      release(error) {
        discarded = error === true;
        client.release(error);
      },
    };
  },
};

// Retries use the ordinary store. Count entries into the real handler so
// receipt replay cannot be mistaken for a second idempotent handler call.
const store = new PostgresActionStore(mode === 'retry' ? pool : faultPool);
const handler = new RoleChange();
const execute = handler.execute.bind(handler);
handler.execute = (...args) => {
  calls++;
  return execute(...args);
};
const service = buildCandidate(
  {
    build: ({ authorize }) => new ActionsService([handler], { store, authorize }),
  },
  'issuance',
);

async function run() {
  try {
    const receipt = await service.execute(actor, actionId);
    assert.equal(mode, 'retry', 'Fault injection did not interrupt execution');
    return { backend, calls, receipt };
  } catch (error) {
    if (mode === 'retry' && error instanceof ActionError)
      return { backend, calls, error: error.code };
    if (mode !== 'lostAck') throw error;
    assert.equal(error.message, 'Connection terminated unexpectedly');
    assert.equal(connectionError, error.message);
    assert.equal(completions, 0);
    assert.ok(discarded);
    return { backend, calls, error: connectionError, completions, discarded };
  }
}

try {
  const result = await run();
  process.send(result);
} finally {
  await pool.end();
  process.disconnect();
}
