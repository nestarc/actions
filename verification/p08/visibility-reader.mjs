import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Client } from 'pg';
import { testDatabaseUrl } from '../../tests/postgres/fixture.cjs';

// A separate login issues the public queries without an application-side
// state filter. Raw relations must also be inaccessible by direct SQL.
export async function withReader(pool, work, { members = false } = {}) {
  const collection = members ? '/members' : '/history';
  const keyColumn = members ? 'member_id' : 'action_id';
  const login = 'p08_reader_' + randomBytes(10).toString('hex');
  const password = randomBytes(24).toString('hex');
  const {
    rows: [{ name }],
  } = await pool.query('SELECT current_database() AS name');
  const url = new URL(testDatabaseUrl());
  url.pathname = '/' + name;
  url.username = login;
  url.password = password;
  await pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' NOSUPERUSER NOINHERIT NOBYPASSRLS;
      GRANT SELECT ON visible_history TO ${login}`);
  const client = new Client({ connectionString: url.href });
  const server = createServer(async (req, res) => {
    try {
      const path = req.url;
      let body;
      if (path === collection) {
        body = (await client.query('SELECT * FROM visible_history ORDER BY ' + keyColumn)).rows;
      } else if (path === '/count') {
        body = (await client.query('SELECT count(*)::int AS n FROM visible_history')).rows[0].n;
      } else {
        const key = path.slice(collection.length + 1);
        body =
          (await client.query(`SELECT * FROM visible_history WHERE ${keyColumn}=$1`, [key]))
            .rows[0] ?? null;
      }
      res
        .writeHead(body === null ? 404 : 200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(body));
    } catch {
      res.writeHead(500).end();
    }
  });
  try {
    await client.connect();
    assert.equal((await client.query('SELECT current_user')).rows[0].current_user, login);
    const privateTables = members
      ? ['member_state', 'published_head', 'stream_head']
      : ['member_history', 'effect_receipts'];
    for (const table of [...privateTables, 'nestarc_inbox', 'publication']) {
      await assert.rejects(client.query('SELECT * FROM ' + table), { code: '42501' });
    }
    if ((await pool.query("SELECT to_regclass('public.changes') AS name")).rows[0].name) {
      await assert.rejects(client.query('SELECT * FROM changes'), { code: '42501' });
    }
    const write = members ? "role='admin'" : "state='CONFIRMED'";
    await assert.rejects(client.query(`UPDATE publication SET ${write} WHERE false`), {
      code: '42501',
    });
    await assert.rejects(client.query("UPDATE visible_history SET role='admin' WHERE false"), {
      code: '42501',
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    async function get(path) {
      const response = await fetch(origin + path, { signal: AbortSignal.timeout(5000) });
      const body = await response.json();
      assert.equal(response.status, body === null ? 404 : 200);
      return body;
    }
    return await work(get);
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await client.end();
    await pool.query(`REVOKE SELECT ON visible_history FROM ${login}; DROP ROLE ${login}`);
  }
}
