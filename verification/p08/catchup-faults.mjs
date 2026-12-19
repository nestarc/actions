import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { contents } from './restore.mjs';

async function outcome(pool, xid, expected) {
  const deadline = performance.now() + 5000;
  do {
    const {
      rows: [row],
    } = await pool.query('SELECT pg_xact_status($1::xid8) AS state', [xid]);
    if (row.state === expected) return;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail(`Transaction ${xid} never reached ${expected}`);
}

// The recovery client has written and verified the full result. An independent
// backend still sees the base. Disconnect at either side of the server commit.
export function interrupt(t, pool, target, sendCommit, probe) {
  return async (db) => {
    assert.deepEqual(await contents(db), target.hashes);
    assert.deepEqual(await contents(pool), target.base.hashes);
    await probe();
    return disconnect(t, db, pool, sendCommit, 'recovery', async () => {
      assert.deepEqual(await contents(pool), target.hashes);
      await probe();
    });
  };
}

export async function disconnect(t, db, pool, sendCommit, label, afterCommit) {
  const {
    rows: [{ xid }],
  } = await db.query('SELECT pg_current_xact_id()::text AS xid');
  const socket = db.connection.stream;
  let completions = 0;
  db.connection.on('commandComplete', () => completions++);
  db.connection.on('readyForQuery', () => completions++);
  const disconnected = new Promise((resolve) => db.on('error', resolve));
  let reply;
  try {
    if (sendCommit) {
      socket.pause();
      reply = db.query('COMMIT').catch((error) => error);
      await outcome(pool, xid, 'committed');
      await afterCommit();
      assert.ok(socket.isPaused());
    }
    assert.equal(db.getTransactionStatus(), 'T');
    assert.equal(completions, 0);
  } finally {
    socket.destroy();
  }
  const error = await disconnected;
  assert.equal(error.message, 'Connection terminated unexpectedly');
  if (reply) assert.equal((await reply).message, error.message);
  const state = sendCommit ? 'committed' : 'aborted';
  await outcome(pool, xid, state);
  assert.equal(completions, 0);
  t.diagnostic(`${label} XID ${xid} ${state}, COMMIT responses=${completions}`);
  throw error;
}
