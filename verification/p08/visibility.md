# P08-14 · Can every row a user reads survive loss of the receiver?

**Yes, for the tested append-only history when the independent archive
survives.** The reader saw 40 unique actions. Recovery returned the exact
values of all 40. An owner reading the raw history at the same point could
see 56 actions, eight of which disappeared with the source.

[P08-13](durability.md) checked the reply to a delivery. A reader can query
the receiver while the delivery is still waiting for the archive. This
experiment tests that separate read path.

## What a successful read promises

Let **O** contain every tuple returned by a successful history list or detail
request before source loss. Each tuple includes tenant, action, member, role
and publication state. Let **R** contain the tuples served after recovery.
For every tested read, the state must be `CONFIRMED` and **O ⊆ R**. Repeated
observations of the same action must match in every field. A committed
archive entry can survive even if the source never made it public, so
recovery can return additional rows after verification.

The [HTTP fixture](visibility-reader.mjs) uses a dedicated PostgreSQL login
with `SELECT` on the `visible_history` view. All three loopback endpoints
use the view without a second application filter.

- `GET /history` must return exactly the confirmed actions, each once.
- `GET /history/<action_id>` must return the same tuple as the list. Both
  hidden and unknown IDs must return HTTP 404 and a JSON null.
- `GET /count` must count only confirmed rows.

The login cannot read the raw history, receipts, Inbox, publication table
or source journal. Attempts to change the table or view must also fail
with SQLSTATE `42501`. The owner query is an intentionally unsafe control.

## When a row becomes visible

Server A hosts the receiver. Server B stores the independent backup,
ordered events and latest recovery point.

| State       | Durable evidence at the receiver                                                               | Reader sees        |
| ----------- | ---------------------------------------------------------------------------------------------- | ------------------ |
| `PENDING`   | Inbox accepted the message. Workers may have claimed it.                                       | Nothing            |
| `PREPARED`  | A committed the business change, receipt, completed Inbox row, event and local state together. | Nothing            |
| `CONFIRMED` | A verified B's committed recovery point and committed a local copy of the verified values.     | The archived tuple |

These are [publication states](visibility.mjs) in the experiment. The
Inbox status machine is unchanged.

1. Take a single `REPEATABLE READ` snapshot on source A. Hash the history,
   receipts and **completed** Inbox rows. Pending and processing claims are
   outside the recovery point. Verify that the events reproduce all three
   hashes before advancing the [archive](durable-archive.mjs) on B.
2. Commit the ordered events and recovery metadata together on B. B checks
   that each new point extends the prior one. A fresh session reads the
   committed point and verifies the base backup, event positions, stream
   digest and reconstructed hashes. A lost archive commit response leaves
   new rows hidden until a fresh check succeeds.
3. In one local transaction, match the history, receipt and Inbox values
   against B. Copy the verified member and role into the publication table.
   Compare the full confirmed prefix with B before committing. A mismatch
   rolls back the batch. A late confirmation cannot demote later rows.
4. Serve the frozen values through a PostgreSQL view restricted to
   `CONFIRMED`. During an archive outage readers can still see the previous
   confirmed values. New work can accumulate privately.

## Concurrent work and fault injection

[Actions and Outbox](batch-sender.mjs) submit 64 approved role changes for
different members of one tenant. This fixture acknowledges queue acceptance
to Outbox so all 64 are available to the [Inbox workers](visibility-workers.mjs).
Here `SENT` means queued. This experiment measures receiver reads only.

In seven waves, eight workers each claim one message. Before releasing
each wave, the test matches eight worker IDs and claims to eight simultaneous
PostgreSQL backends and transaction IDs. After each wave it checks that the
history, receipt, Inbox completion, journal entry and `PREPARED` row share
the handler's transaction ID. The stream counter and test insert counter
serialize the final writes. Eight messages remain queued at source loss.

The [source test](visibility.integration.mjs) checks the list, count, all 64 detail
requests and one unknown ID at 22 checkpoints. It also issues continuous
list requests during the last wave. Selected checkpoints per run follow.

| Checkpoint                                                                            | Local history | Committed on B | Public |
| ------------------------------------------------------------------------------------- | ------------: | -------------: | -----: |
| First eight workers finish while B refuses connections                                |             8 |              0 |      0 |
| One prepared value differs from B, blocking publication                               |             8 |              8 |      0 |
| All eight match but the local publication has yet to commit                           |             8 |              8 |      0 |
| Confirmed value edited in the raw table, next archive rejected                        |            16 |              8 |      8 |
| Archive connection lost before commit                                                 |            16 |              8 |      8 |
| Third wave finishes while the second wave's archive transaction stays open            |            24 |              8 |      8 |
| The delayed archive commit is confirmed                                               |            24 |             16 |     16 |
| B commits but its reply is lost, then local confirmation aborts                       |            24 |             24 |     16 |
| Fresh confirmation succeeds                                                           |            24 |             24 |     24 |
| Local confirmation commits without a reply, then an older confirmation for 32 returns |            40 |             40 |     40 |
| B commits eight more changes without a reply                                          |            48 |             48 |     40 |
| Final eight workers finish while B refuses connections                                |            56 |             48 |     40 |

B refuses new sessions to its test database with `ALLOW_CONNECTIONS false`.
The [disconnect helper](catchup-faults.mjs) destroys real PostgreSQL sockets
either before commit or after an independent session sees the committed
transaction via `pg_xact_status`. The disconnected client receives zero
commit completions. The two raw edits are controlled fault injections and
are reverted before normal replication resumes.

## Recovering without the source

The [runner](../../scripts/check-postgres.mjs) checks two distinct PostgreSQL
servers and uses separate volumes. The source fixtures close without
draining the backlog. The runner removes A and its volume, sends `SIGKILL`
to B, then restarts B with its volume intact. B has `fsync=on` and
`synchronous_commit=on`.

A [new process](visibility-restore.integration.mjs) restores the empty base from B
with `pg_restore`, then [replays](catchup.md) the verified journal into a
fresh database on B. The public view starts empty. Revalidation publishes
48 rows, and repeating confirmation changes zero rows. The test checks
48 inserts, 48 histories, 48 receipts and 48 Inbox completions. Only after
reading the recovered list and details does it open the separate client
trace for comparison. The runner deletes that temporary trace on exit.

The final source state explains the difference between 40 and 48.

| Source state at loss                   | Rows | Visible before loss | Available after recovery |
| -------------------------------------- | ---: | ------------------: | -----------------------: |
| `CONFIRMED`                            |   40 |                  40 |                       40 |
| `PREPARED`, committed on B, reply lost |    8 |                   0 |                        8 |
| `PREPARED`, only on A                  |    8 |                   0 |                        0 |
| `PENDING`                              |    8 |                   0 |                        0 |

## Reproduce and interpret the result

Five runs used ten fresh containers. Each passed six source tests including
the enclosing test, and one separate recovery test. Across 280 worker
transactions, the reader saw **200 distinct actions across the five runs**.
All 200 survived. Recovery also returned 40 previously unseen actions after
revalidation. The owner control lost 40 of 280 actions.

At 110 fixed checkpoints and during 278 additional list reads, the test
compared 14,560 returned rows with recovery, including repeated reads.
Every field matched. The number of continuous reads varies with scheduling.
The eight local-only effects per run were deliberately withheld from B.
Their loss count describes this schedule.

Follow the [delivery prerequisites](delivery.md#reproduce), then run
`npm run verify:p08-14`. The command always creates its own two Docker
containers. The runs used Node.js 24.23.0, PostgreSQL 16.16, local Actions
0.1.0, Outbox 0.5.0, Inbox 0.2.0 and Prisma 7.10.1.

This is a bounded experiment with a trusted, surviving archive on the
same Docker host. It uses application-level replication, an empty base,
one effect type and one append per business key. The full-prefix checks
favor inspection over throughput. The results cover the fixture's three
read endpoints. They do not establish guarantees for caches, direct owner
access, unrelated APIs, mutable histories, deletion, multi-tenant isolation,
a rolled-back archive or loss of both volumes. The shipped Actions runtime
and schema are unchanged.

[P08-15](revision.md) tests changes to the same member across multiple
revisions, including confirmed deletions and delayed updates after recovery.
