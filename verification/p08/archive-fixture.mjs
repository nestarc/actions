import assert from 'node:assert/strict';
import { Client } from 'pg';
import { testDatabaseUrl } from '../../tests/postgres/fixture.cjs';
import { archiveName, installArchive, onArchive } from './durable-archive.mjs';

export async function setupArchive(t) {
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
  return remote;
}

// Only the database created by this test on B refuses new connections. The
// independent admin connection stays available to end the outage.
export async function offline(run) {
  await onArchive(async (admin) => {
    await admin.query('ALTER DATABASE ' + archiveName + ' WITH ALLOW_CONNECTIONS false');
    try {
      await run();
    } finally {
      await admin.query('ALTER DATABASE ' + archiveName + ' WITH ALLOW_CONNECTIONS true');
    }
  }, true);
}
