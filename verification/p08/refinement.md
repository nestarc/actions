# P08-4 · Comparing AnTT paths with Actions and PostgreSQL

> This page records the original comparison at `b2308be`. The [current
> replay](frozen/README.md) uses pinned JSONL and a separate JS reconstruction
> of the same 232 paths. Run `npm run verify:p08-4` with Docker and the
> development dependencies. The historical trace hash remains unchanged.

**All 232 generated paths matched both issuance policies.** Each policy compared
1,333 observations across seven reachable states, 23 state/event pairs and
all nine model replies. A separate control detected a commit that the model
forbids when the worker used the legacy policy without the issuance check.

## Reproduce the historical study at `b2308be`

Use the [repository prerequisites](../README.md#reproduce) and the
[pinned AnTT build](antt/README.md#reproduce). Run from the Actions root.

```sh
node verification/p08/antt/paths.mjs > /tmp/p08-paths.json
npm run verify:p08-4
```

The first command optionally exports the generated expectations for inspection.
The second builds Actions and generates its own expectations on every run.
Leave `ACTIONS_TEST_DATABASE_URL` unset to use a disposable PostgreSQL 16
Docker container. Every path gets a fresh schema, restricted application
role and approved action. A mismatch fails the test with the command path.

## Which paths are generated?

The [generator](antt/Paths.antt) starts at `ready original` in the
[P08-3 model](antt/src/Lib.antt). It enumerates a tree of four commands.
The first command is one of four serial operations or eight concurrent
schedules. At each of the next three levels, AnTT uses `run` to find the
current state, then expands every applicable serial operation.

- `execute` runs the worker. An acquired lock leads to a commit attempt.
- `failWrite` forces the final ledger event to fail. It is available only
  when the action is approved with the original issuance.
- `withdraw` deletes a live permission. An absent row cannot be withdrawn.
- `replace` reissues an absent permission or atomically deletes and reinserts
  a live one. Every issued ID must be fresh within the path.

| First command                                                           |   Paths | Observations |
| ----------------------------------------------------------------------- | ------: | -----------: |
| Any serial operation                                                    |      88 |          435 |
| Delete or replace while the permission lookup waits                     |      34 |          170 |
| Roll back the blocked lookup's conflicting deletion                     |      21 |          126 |
| Replace after the worker starts but before the permission lookup        |      21 |          126 |
| Worker holds the lock while a delete waits, then commits or aborts      |      26 |          182 |
| Worker holds the lock while a replacement waits, then commits or aborts |      42 |          294 |
| **Total**                                                               | **232** |    **1,333** |

Each command expands to one or more model events. The 232 distinct event
sequences have lengths four through eight and include all six
[P08-2 schedules](concurrency.md) as paths or prefixes.

The [reader](antt/paths.mjs) appends the generator to an unchanged copy
of the entire proof module in a temporary directory. It runs `antt check`
and `antt nf` with caching disabled. AnTT computes the event, reply and
successor state for every step using the original `step` definition. The
reader decodes the resulting constructor tree and walks it to each leaf.
Missing tools, rejected declarations and malformed trees fail the run.

## What the database must show

The [driver](postgres-driver.mjs) receives only command names. It calls the
real Actions service with the [experimental policy](candidate.mjs) and
PostgreSQL adapter at `READ COMMITTED`. The [test](refinement.integration.mjs)
compares the resulting list of (event, reply, phase, grant) tuples to
AnTT's list after each command.

- **Permission changes first.** The driver holds a deletion open and observes
  the worker waiting through `pg_blocking_pids()`. The waiting statement can
  return `FORBIDDEN` even when a replacement commits. The next lookup sees
  the fresh ID and returns `STALE_PLAN`. A separate schedule locks the
  delegation row to pause the worker before its permission lookup.
- **Worker first.** A table lock stops the final ledger event insert. The
  test checks the worker's pending lock on that table and probes the approver
  row with `FOR UPDATE NOWAIT`, requiring SQLSTATE `55P03`. A competing
  deletion must block on that worker's PID. After releasing the ledger gate,
  the driver keeps the queued deletion uncommitted for one more observation.
  This separates the worker's commit or rollback from the permission change.
- **Rollback and replay.** Only SQLSTATE `23514` on the injected
  `fail_execution` constraint counts as the forced abort. A successful
  replay must return the original receipt and leave persisted effects unchanged.

At every observation a [separate tenant-scoped transaction](postgres-helpers.mjs)
reads the ledger, role and version, original approval binding, live issuance,
Outbox count and payload, and execution event count and actor. The grant
classification comes from the observed IDs. The committed ledger distinguishes
`ready` and `done`. The lock observations identify `held` while the ledger
still shows the approved state to other readers.

### Example with a failed worker

For `workerDeleteFail → execute → replace → execute`, the model and database
agree on all seven observations.

| Event                           | Reply        | State after event |
| ------------------------------- | ------------ | ----------------- |
| Worker checks the approval      | `acquired`   | `held original`   |
| Delete attempts to take the row | `waiting`    | `held original`   |
| Ledger event fails              | `rolledBack` | `ready original`  |
| Delete commits                  | `changed`    | `ready absent`    |
| Retry                           | `forbidden`  | `ready absent`    |
| Permission reissued             | `changed`    | `ready replaced`  |
| Retry                           | `stale`      | `ready replaced`  |

## Evidence and limits

The original candidate and the [P08-23 example](adoption.md) use separate
approval transactions and binding tables. Both runs on Node.js 24.23.0 and
PostgreSQL 16.16 produced identical traces. Each observed 172 acquisitions,
88 commits, 84 rollbacks, 94 replays, 86 denials, 122 stale plans, 577 applied
permission changes, 68 waiting changes and 42 pauses. The SHA-256 of
the ordered, compact JSON traces matched for AnTT and PostgreSQL
(`79b42e1d3141e0ec4af7abf3dc9f6378a1cc3117dc45b2d65d0159f82bcbd385`).
The digest excludes random IDs, backend PIDs and timings. The comparison
checks each tuple directly before computing the digest.

The control uses the generated `replace → execute` prefix. It keeps the
candidate's original approval binding and switches only the worker to the
legacy [live-authority check](../../examples/role-change.cjs). The expected reply is
`stale` with the action still approved. The observed reply is `committed`
with one role change, one Outbox row and one execution event. Only this
specific difference passes the control. Its observations are excluded from
the candidate totals.

This is bounded evidence of agreement for the chosen schedules and the
[P08-3 assumptions](antt/README.md#assumptions-and-limits). The mapping
from command names to SQL schedules and observations is handwritten.
Longer paths, multiple races in one path, other isolation levels, request
timeouts, external side effects and a general implementation refinement
proof remain outside the experiment.
