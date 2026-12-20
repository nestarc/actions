# P08-2 · PostgreSQL lock ordering

**An approver permission withdrawal can stop an execution until the worker
locks that permission.** Once the worker holds the shared row lock, withdrawal
waits for the worker to commit or roll back. Starting the execution request
first does not guarantee it gets that lock.

The [test](concurrency.integration.mjs) runs the [issuance ID policy](candidate.mjs)
through the actual Actions service and PostgreSQL adapter. It removes the
approver's permission row. The action itself stays approved unless it commits.
An explicit decision to revoke an action is a different operation.

## Results

All six schedules passed in five consecutive runs on Node.js 24.23.0 and
PostgreSQL 16.16 at `READ COMMITTED` (30/30). Each run used a fresh container.
For example, in the execution-first commit case, PostgreSQL reported worker
PID 77 waiting for the test connection (76) and the deletion (78) waiting
for the worker (77). The test discovers these IDs on each run.

| Order at the database                                                          | First execution  | Committed changes | Subsequent request for the same action                        |
| ------------------------------------------------------------------------------ | ---------------- | ----------------: | ------------------------------------------------------------- |
| Permission deletion commits while the worker waits                             | `FORBIDDEN`      |                 0 | `STALE_PLAN` after reissue                                    |
| Deletion and reinsertion commit together while the worker waits on the old row | `FORBIDDEN`      |                 0 | `STALE_PLAN`                                                  |
| Permission deletion rolls back while the worker waits                          | Success          |                 1 | Same receipt                                                  |
| Execution starts, then replacement commits before the approver lookup          | `STALE_PLAN`     |                 0 | Original approval remains bound to the old ID                 |
| Worker locks the permission and commits while deletion waits                   | Success          |                 1 | Same receipt after withdrawal and after reissue               |
| Worker locks the permission but the ledger event fails while deletion waits    | SQLSTATE `23514` |                 0 | `FORBIDDEN` after withdrawal, then `STALE_PLAN` after reissue |

Each committed change means one promotion, one Outbox row and one execution
event. A separate tenant-scoped transaction checks the stored result, member
role and version, both counts, the original approval binding and the current
issuance ID in one query. A replay requires inspection rights and leaves the
counts unchanged.

### Why the two replacement orders give different errors

Under [Read Committed](https://www.postgresql.org/docs/16/transaction-iso.html#XACT-READ-COMMITTED),
the waiting `SELECT ... FOR SHARE` looks for rows visible at statement start.
When the original row disappears, the replacement inserted by that transaction
is outside the statement's snapshot. The [example policy](../../examples/role-change.cjs)
finds no permission and denies execution. A subsequent lookup sees the new row
and the candidate rejects its different issuance ID. The same ID mismatch
occurs on the first request if replacement commits before the lookup starts.

## Reproduce

Follow the [repository prerequisites](../README.md#reproduce), then run
`npm run verify:p08-2` from the repository root. With `ACTIONS_TEST_DATABASE_URL`
unset, the runner starts and removes a local PostgreSQL 16 container. Each
scenario gets its own schema and restricted application role.

The tests verify actual waiting sessions with `pg_locks` and
[`pg_blocking_pids()`](https://www.postgresql.org/docs/16/functions-info.html).
The output includes both backend PIDs. Missing a required wait within five
seconds fails the test. The polling interval only controls observation frequency.

- For withdrawal first, a dedicated connection keeps the permission deletion
  uncommitted until the worker waits on it.
- To replace the permission before lookup, a lock on the delegation row
  pauses the worker at the preceding policy check.
- For execution first, a test connection holds a table lock that delays the
  final ledger event insert. The test observes the worker waiting for that
  connection and the permission deletion waiting for the worker. Releasing
  the table lock permits the commit or a forced constraint failure.

The two mechanisms serve different purposes. The
[shared row lock](https://www.postgresql.org/docs/16/explicit-locking.html#LOCKING-ROWS)
orders withdrawal against an in-flight write. The issuance ID detects a
replacement once it becomes visible. This assumes every regrant gets a fresh
ID. The experiment covers these six schedules with a valid deadline, unchanged
target and authorized caller. It does not establish guarantees for external
side effects, remote policy services or every possible interleaving.

[P08-3](antt/README.md) maps each schedule to an AnTT trace and proves safety
for arbitrary finite traces under explicit assumptions about the database.
