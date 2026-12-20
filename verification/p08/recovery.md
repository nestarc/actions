# P08-6 · Worker loss and commit recovery

**Retry the same action ID.** When the worker died before commit, PostgreSQL
rolled back the entire transaction. The next worker could execute once if
the original approval was still valid. When the database committed but the
driver missed the acknowledgement, an authorized retry returned the stored
receipt with zero calls to the business handler.

## Results

Five runs on PostgreSQL 16.16 at `READ COMMITTED` and Node.js 24.23.0 passed
65 cases. Each case used a fresh approval, one interrupted worker and two
retries in separate processes. No action produced two committed role changes,
Outbox rows or execution events.

| Fault                       | Approver permission at retry                | Cases | First retry  | Second retry                 | Commits per action |
| --------------------------- | ------------------------------------------- | ----: | ------------ | ---------------------------- | -----------------: |
| Before commit               | Original                                    |    15 | Execute      | Replay                       |                  1 |
| Before commit               | Withdrawn                                   |    15 | `FORBIDDEN`  | `FORBIDDEN`                  |                  0 |
| Before commit               | Reissued                                    |    15 | `STALE_PLAN` | `STALE_PLAN`                 |                  0 |
| Commit acknowledgement lost | Original, withdrawn or reissued             |    15 | Replay       | Replay                       |                  1 |
| Commit acknowledgement lost | Original, caller access temporarily removed |     5 | `FORBIDDEN`  | Replay after access restored |                  1 |

The 45 pre-commit crashes left the action approved with no result. Fifteen
retries still had authority to make a new change. The other 30 actions
remained approved with no committed effects. The 20 lost acknowledgements
left 20 executed actions. All 35 authorized retries of those actions returned
the receipt read before the connection was cut. The other five retries
returned no receipt because the agent lacked inspection rights.

## Fault placement

The [test](recovery.integration.mjs) uses the [issuance ID policy](candidate.mjs),
the [role-change example](../../examples/role-change.cjs) and the actual
[PostgreSQL store](../../src/postgres/index.ts). Each [worker](recovery-worker.mjs)
starts with its own process, service, pool and restricted database session.
The test passes the schema, action ID and fault mode. A retry receives no
prior receipt or open connection.

The first worker reports a snapshot from its transaction, including its
PostgreSQL transaction ID (XID). The parent observes the XID independently
with `pg_xact_status` and checks the session in `pg_stat_activity`.

| Stop point     | Inside the worker                                               | Visible to another session at interruption |
| -------------- | --------------------------------------------------------------- | ------------------------------------------ |
| `role`         | Role updated, no Outbox row yet                                 | Approved, no effects                       |
| `outbox`       | Role and Outbox staged, ledger still approved                   | Approved, no effects                       |
| `beforeCommit` | Role, Outbox, receipt and execution event staged                | Approved, no effects                       |
| `lostAck`      | All statements completed, COMMIT sent and pending in the driver | Executed, receipt and all effects visible  |

For the first three points the parent requires a live transaction and an
idle-in-transaction backend, then sends `SIGKILL` only to its own forked
worker. The test requires that exact exit signal, disappearance of the
backend and an aborted XID before retrying.

For `lostAck` the test pauses socket reads immediately before sending a real
`COMMIT`. The parent waits until the same XID is committed, the backend is
idle and a separate reader sees the executed receipt. Only then does it tell
the worker to destroy its socket. At that instant the driver's COMMIT promise
must still be pending, its transaction status must still be `T` and it must
have received zero `commandComplete` or `readyForQuery` events for COMMIT.
The store must surface the connection failure and discard the client.
This injects loss at the driver boundary. TCP bytes may already have been
buffered by the operating system.

For example, in the first run, XID 905 on backend 119 committed before
the driver lost its connection. The approver permission was withdrawn and
reissued. Backends 120 and 121 each returned the saved receipt. The only
committed writer remained backend 119.

## How retries are checked

The [write audit](write-audit.mjs) counts role updates using a sequence
that survives rollback and records writer PIDs in the business transaction.
The [independent snapshot](postgres-helpers.mjs) checks the original binding,
current issuance, action result, member role and version, Outbox count and
payload, and execution event count and actor. Each retry also counts calls
to the real handler and compares the entire receipt with the stored result.

A caller that loses a response cannot infer whether COMMIT succeeded from
the connection error alone. Keep the original action ID and retry with the
same actor. For a retained receipt the service rechecks inspection rights.
For an approved action it rechecks execution authority and the plan. The
test treats `FORBIDDEN` and `STALE_PLAN` as explicit denials.

## Reproduce and interpret

Follow the [repository prerequisites](../README.md#reproduce) on a host
with Node.js, Docker and POSIX signals. Run `npm run verify:p08-6` from the
Actions root. With `ACTIONS_TEST_DATABASE_URL` unset, each run creates a
disposable PostgreSQL 16 container and tests 13 cases. The output identifies
worker processes, backend PIDs, XIDs, handler calls and committed writers.

The socket experiment uses the installed `pg` 8.23.1 connection interface.
Recheck the fault placement when changing drivers. The results assume the
same action ID and retained receipt, stable target and valid deadline.
They cover local database effects. A database server crash, replica failover,
receipt deletion, external API calls and delivery from the Outbox are outside
the experiment.
