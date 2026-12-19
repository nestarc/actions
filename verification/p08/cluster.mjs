import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Client } from 'pg';

const [A, B, W] = JSON.parse(process.env.P08_CLUSTER);
const urls = { A, B, W };
export const initial = { owner: 'A', epoch: 1 };
export const history = [
  { id: 'a1', generation: 'old', version: 1, role: 'member' },
  { id: 'a2', generation: 'old', version: 2, role: 'admin' },
  { id: 'a3', generation: 'old', version: 3, role: null },
  { id: 'b1', generation: 'new', version: 1, role: 'member' },
];
const hash = (pos, previous, body) =>
  createHash('sha256')
    .update(JSON.stringify([pos, previous, body]))
    .digest('hex');

async function on(node, work, admin = false) {
  const url = urls[node];
  if (!url) throw new Error('Server removed');
  assert.match(url, /^postgresql:\/\/actions_test:[0-9a-f]{48}@127\.0\.0\.1:\d+\/actions_test$/);
  const db = new Client({
    connectionString: admin ? new URL('/postgres', url).href : url,
    connectionTimeoutMillis: 3000,
    statement_timeout: 10000,
  });
  // A test deliberately terminates a witness backend while a remote insert commits.
  db.on('error', () => {});
  try {
    await db.connect();
    return await work(db);
  } finally {
    await db.end();
  }
}

export const query = (node, sql, args) => on(node, async (db) => (await db.query(sql, args)).rows);

export async function install(t) {
  const info = await Promise.all(
    ['A', 'B', 'W'].map(async (node) => {
      const [row] = await query(
        node,
        `SELECT system_identifier, current_setting('server_version') AS version,
      current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS sync FROM pg_control_system()`,
      );
      assert.equal(row.fsync, 'on');
      assert.equal(row.sync, 'on');
      return row;
    }),
  );
  assert.equal(new Set(info.map((i) => i.system_identifier)).size, 3);
  t.diagnostic(
    'Three independent PostgreSQL ' +
      info[0].version +
      ' servers with fsync and synchronous commit',
  );
  await Promise.all(
    ['A', 'B'].map((node) =>
      query(
        node,
        `CREATE TABLE entries(
    pos int NOT NULL, previous text NOT NULL, digest text NOT NULL, body text NOT NULL, PRIMARY KEY(pos,digest))`,
      ),
    ),
  );
  await query(
    'W',
    `CREATE TABLE fence(singleton boolean PRIMARY KEY CHECK(singleton), owner text CHECK(owner IN ('A','B')) NOT NULL,
    epoch int NOT NULL, pos int NOT NULL, digest text NOT NULL);
    INSERT INTO fence VALUES (true,'A',1,0,'root')`,
  );
}

// Take the same lock for publication, serving reads and changing owners.
// Closing a failed session rolls back its open witness transaction.
async function locked(token, work, hooks = {}) {
  return on('W', async (db) => {
    await db.query('BEGIN');
    hooks.open?.(db.processID);
    const {
      rows: [head],
    } = await db.query('SELECT owner,epoch,pos,digest FROM fence FOR UPDATE');
    if (head.epoch !== token.epoch || head.owner !== token.owner) throw new Error('Fenced');
    await hooks.locked?.(db.processID);
    const result = await work(db, head);
    if ((await db.query('COMMIT')).command !== 'COMMIT') throw new Error('Unconfirmed');
    return result;
  });
}

// A losing writer may have stored another entry at the same position.
// Only the exact chain ending at the witness digest is visible.
async function prefix(node, head) {
  const rows = await query(node, 'SELECT * FROM entries WHERE pos BETWEEN 1 AND $1', [head.pos]);
  const index = new Map(rows.map((row) => [row.pos + ':' + row.digest, row]));
  const result = [];
  let digest = head.digest;
  for (let pos = head.pos; pos > 0; pos--) {
    const row = index.get(pos + ':' + digest);
    if (!row || hash(pos, row.previous, row.body) !== digest)
      throw new Error('Incomplete or corrupt prefix');
    result.push(row);
    digest = row.previous;
  }
  if (digest !== 'root') throw new Error('Invalid root');
  return result.reverse();
}

async function stage(node, { pos, previous, digest, body }) {
  await query(node, `INSERT INTO entries VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [
    pos,
    previous,
    digest,
    body,
  ]);
}

export function read(token) {
  return locked(token, async (_, head) =>
    (await prefix(head.owner, head)).map((e) => JSON.parse(e.body)),
  );
}

export function append(token, event, hooks = {}) {
  const body = JSON.stringify(event);
  return locked(
    token,
    async (db, head) => {
      const chain = await prefix(head.owner, head);
      const prior = chain.find((e) => JSON.parse(e.body).id === event.id);
      if (prior) {
        if (prior.body !== body) throw new Error('Conflicting retry');
        if (hooks.mirror) await prefix(other(head.owner), head);
        return prior.pos;
      }
      const pos = head.pos + 1;
      const digest = hash(pos, head.digest, body);
      await stage(head.owner, { pos, digest, previous: head.digest, body });
      await prefix(head.owner, { pos, digest });
      if (hooks.mirror) {
        const standby = other(head.owner);
        await stage(standby, { pos, digest, previous: head.digest, body });
        await prefix(standby, { pos, digest });
      }
      await hooks.staged?.(db.processID);
      const result = await db.query(
        `UPDATE fence SET pos=$1,digest=$2
      WHERE owner=$3 AND epoch=$4 AND pos=$5 AND digest=$6`,
        [pos, digest, token.owner, token.epoch, head.pos, head.digest],
      );
      if (result.rowCount !== 1) throw new Error('Fenced');
      return pos;
    },
    hooks,
  );
}

const other = (owner) => (owner === 'A' ? 'B' : 'A');

// Refuse new connections to just the disposable test DB. No existing
// connections are reused by on(), so every protocol operation sees the fault.
export async function outage(node, work) {
  await on(
    node,
    async (admin) => {
      await admin.query('ALTER DATABASE actions_test ALLOW_CONNECTIONS false');
      try {
        await work();
      } finally {
        await admin.query('ALTER DATABASE actions_test ALLOW_CONNECTIONS true');
      }
    },
    true,
  );
}
export function replicate(token) {
  return locked(token, async (_, head) => {
    for (const entry of await prefix(head.owner, head)) await stage(other(head.owner), entry);
    return (await prefix(other(head.owner), head)).length;
  });
}

export function promote(token, hooks = {}) {
  return locked(
    token,
    async (db, head) => {
      const next = other(head.owner);
      await prefix(next, head);
      const {
        rows: [receipt],
      } = await db.query(
        `UPDATE fence SET owner=$1, epoch=epoch+1
      WHERE owner=$2 AND epoch=$3 AND pos=$4 AND digest=$5 RETURNING owner,epoch`,
        [next, token.owner, token.epoch, head.pos, head.digest],
      );
      if (!receipt) throw new Error('Fenced');
      return receipt;
    },
    hooks,
  );
}
