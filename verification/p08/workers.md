# P08-5 · Concurrent workers on one approved action

**No action committed more than one role change.** Five runs on PostgreSQL
16.16 at `READ COMMITTED` passed all 135 cases. Each case used one fresh
approval and 2, 8 or 20 concurrent calls to `ActionsService.execute`.

Across those 1,350 calls, 585 returned a successful receipt, 165 returned
`FORBIDDEN`, 570 returned `STALE_PLAN` and 30 reached the injected ledger
failure. Of 90 role updates, 30 rolled back and 60 committed on distinct
actions. The remaining 75 actions had no committed change. These totals
exclude the separate retry after each batch.

The results apply to the [issuance ID candidate](candidate.mjs). The
[original example](../README.md#finding) permitted an old approval after
reissue. [P08-23](adoption.md) closes that gap in the development build.

## Observed outcomes

The [test](workers.integration.mjs) runs nine schedules at each worker count. Let
**N** be the number of workers. A replacement deletes the original permission
and inserts a fresh issuance in one transaction unless the row says otherwise.

| Order at PostgreSQL                                          | Worker outcomes                            | Role updates attempted | Committed |
| ------------------------------------------------------------ | ------------------------------------------ | ---------------------: | --------: |
| Two withdrawals and reissues commit separately before lookup | N stale                                    |                      0 |         0 |
| Delete commits, reissue waits until workers finish           | N forbidden                                |                      0 |         0 |
| Replacement commits while the first lookup waits             | 1 forbidden, N−1 stale                     |                      0 |         0 |
| Replacement rolls back while the first lookup waits          | N identical receipts                       |                      1 |         1 |
| First worker commits, replacement commits                    | N identical receipts                       |                      1 |         1 |
| First worker commits, replacement rolls back                 | N identical receipts                       |                      1 |         1 |
| First worker aborts, replacement commits                     | 1 injected failure, N−1 stale              |                      1 |         0 |
| First worker and replacement both abort                      | 1 injected failure, N−1 identical receipts |                      2 |         1 |
| All workers released together to race the replacement        | N stale in all 15 races observed           |                      0 |         0 |

In the final schedule the test does not preselect the winning worker or
force the order of the permission lookup and replacement. A worker win
requires one commit and identical receipts. If replacement wins, the only
permitted outcomes are stale plans with at most one denial for an in-flight
lookup on the deleted row. The other schedules force both orders.

The most informative case is the double rollback. In one 20-worker run,
PID 392 reached the ledger insert while PID 391 waited to delete its
permission. When 392 aborted, the other 19 workers were still queued.
The replacement also rolled back, so the original issuance remained valid.
PID 398 then committed the only change. All 19 successful responses matched
the persisted receipt. When replacement committed instead, the same 19
requests returned `STALE_PLAN` and the write count stayed zero.

## How the test distinguishes updates from receipts

1. The [issuance policy](candidate.mjs) records the permission ID at approval.
   Each worker uses a separate service instance, sharing the real PostgreSQL
   store and pool. The test requires N distinct PostgreSQL backend PIDs with
   a granted `RowShareLock` on the private action table. In a single poll of
   `pg_locks` and `pg_blocking_pids()`, every follower must lead directly or
   through another waiter to the first worker, which waits on the test's lock.
   The test fails if it cannot observe the queue within five seconds.
2. In the worker-first cases, a table lock pauses the first worker at its
   final event insert. The permission deletion must block on that worker.
   A queued lock on the private delegation table holds the followers at
   their next lookup. The test checks the exact remaining N−1 PIDs before
   completing or rolling back the replacement and releasing them.
3. A test-only trigger records each updated role in a table with no uniqueness
   constraint. The sequence counts attempts even across rollback. The audit
   row and writer PID survive only on commit. In the failure cases a second
   trigger rejects just the first attempt's execution event with SQLSTATE
   `23514` and constraint name `p08_abort_first`. A later worker can succeed.
4. A [separate tenant-scoped read](postgres-helpers.mjs) checks the action
   state, result, role and version, original binding, live ID, Outbox payload
   and execution actor. Each action must satisfy the following equality
   before and after an additional execution request.

```text
committed role updates = member version − 1 = Outbox rows
                       = executed events = 1 if executed, 0 if approved
```

## Reproduce and interpret

Follow the [repository prerequisites](../README.md#reproduce) and run
`npm run verify:p08-5` from the Actions root. With `ACTIONS_TEST_DATABASE_URL`
unset, the runner creates and removes a local PostgreSQL 16 container.
Each run covers 27 cases and 270 concurrent worker calls. The log includes
the observed PID sets, attempts, writer PID, receipt and error counts.
The five runs above used Node.js 24.23.0 and a fresh container each time.

[P08-3](antt/README.md) assumes serialized workers for one retained action.
[P08-4](refinement.md) compares generated paths with one worker. This
experiment exercises that serialization with overlapping database sessions
in one Node.js process. The gates and measurement triggers exist only in
disposable test schemas. These results cover the experimental issuance policy,
the sampled schedules and database commits. They leave arbitrary schedules,
process crashes and external Outbox delivery unproved.
