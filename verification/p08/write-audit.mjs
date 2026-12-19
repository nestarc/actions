import assert from 'node:assert/strict';

// The sequence survives rollback. The unconstrained audit rows commit with
// the business update. Neither introduces a uniqueness check on the action.
export async function instrument({ owner, schema }) {
  await owner.query(`
    CREATE SEQUENCE p08_attempts CACHE 1;
    CREATE TABLE p08_writes (attempt bigint, worker integer);
    GRANT USAGE ON SEQUENCE p08_attempts TO ${schema}_app;
    GRANT INSERT ON p08_writes TO ${schema}_app;
    CREATE FUNCTION p08_record_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO p08_writes VALUES (nextval('p08_attempts'), pg_backend_pid());
      RETURN NEW;
    END $$;
    CREATE TRIGGER p08_role_change AFTER UPDATE OF role ON demo_members
      FOR EACH ROW EXECUTE FUNCTION p08_record_write();
  `);
}

export async function measure(ctx, attempts, writer) {
  const { rows } = await ctx.db.owner.query(`
    SELECT CASE WHEN is_called THEN last_value::int ELSE 0 END AS attempts,
           ARRAY(SELECT worker FROM p08_writes ORDER BY attempt) AS writers
      FROM p08_attempts`);
  assert.deepEqual(rows, [{ attempts, writers: writer ? [writer] : [] }]);
  return rows[0];
}
