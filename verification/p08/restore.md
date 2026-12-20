# P08-11 · Recovering after a partial PostgreSQL restore

**Keep the receiver closed until its business data, effect receipts and Inbox
agree with an independently chosen recovery point.** In this experiment an
HTTP 204 could accompany zero, one or two copies of the required history
row. A receipt alone could mean either an accidental loss or an intentional
deletion.

## What went wrong

The [test](restore.integration.mjs) commits one real Actions role change, publishes it
through Outbox and receives it over HTTP using the [P08-10 handler](effect-receipts.md).
The sender remains intact with the message marked `SENT`. The receiver stores
one history row, one effect receipt and one completed Inbox record together.

We took three logical backups from that receiver. The first preceded delivery,
the second followed completion and the third followed intentional deletion
of history and Inbox. Each `pg_dump` used the same exported PostgreSQL snapshot
as its manifest. The manifest holds SHA-256 digests of the archive and each
table's ordered JSONB rows. It includes every application column and excludes
PostgreSQL system columns and the test counter.

For each control we used `pg_restore` to load a fresh database from the first
two backups. Each digit selects the earlier (0) or later (1) copy of a
table, in order **history, effect receipt, Inbox**. The required recovery
point here is the completed delivery. Each result is the final number of
history rows after one HTTP redelivery. The two ID columns use separate
restores so the first delivery cannot repair the second experiment.

| Restored tables | Original ID | New ID | Explanation                                                                                |
| --------------- | ----------: | -----: | ------------------------------------------------------------------------------------------ |
| `000`           |           1 |      1 | Only an explicit replay recovered the missing row. A normal Outbox poll published nothing. |
| `001`           |       **0** |      1 | The completed Inbox suppressed the original message.                                       |
| `010`           |       **0** |  **0** | The receipt suppressed both writes despite the missing history.                            |
| `011`           |       **0** |  **0** | The Inbox or receipt suppressed each write.                                                |
| `100`           |       **2** |  **2** | No deduplication record survived.                                                          |
| `101`           |           1 |  **2** | The original ID hid the missing receipt. A replacement ID duplicated the write.            |
| `110`           |           1 |      1 | The receipt still matched both deliveries.                                                 |
| `111`           |           1 |      1 | All three tables matched the target.                                                       |

All 16 controls returned HTTP 204. Three duplicated history and five left
history missing. We chose the cases to expose failure modes. Their counts
cannot estimate incident rates. The history table allows duplicates. The test
checks committed rows and a trigger counter. PostgreSQL `COPY` increments
the counter during restore, so each retry is measured from its restored
baseline.

## Recovery rule

1. **Choose the target independently.** Retain a trusted manifest outside
   the database being recovered. The test driver keeps it in memory. A
   matching old archive and old manifest passed their own check at `000`,
   even though the sender had already received success. The target must
   account for every required completion and intentional deletion.
2. **Isolate the candidate.** The [gate](restore.mjs) returns HTTP 503
   before Inbox acceptance while closed. Compare the contents of all three
   tables against the target. Matching counts alone missed changed roles,
   fingerprints or message IDs.
3. **Prefer one complete restore.** If any table differs, keep that database
   offline. Verify the target archive digest and restore all three tables into
   a fresh database in one `pg_restore --single-transaction`. A deferred
   trigger raised an error after seeing all three tables populated. All
   three loads and the counter increment rolled back. A clean retry passed.
4. **Limit reconstruction to data that can be verified.** In this one-event
   fixture a surviving, unpurged completion contains every field needed
   to rebuild the history row and [fingerprint](effect-receipts.mjs).
   `rebuildFromInbox` takes write-conflicting table locks, verifies the Inbox
   digest and route, and fills only empty tables. It compares all three
   digests before commit. An inconsistent surviving receipt rolled back the
   attempted history repair. Repeating a successful repair changed no rows.
   An incoming message never supplies the repair data.
5. **Recheck before reopening.** Only one validated candidate can become
   active in the test process. The original and replacement message IDs
   must both complete with zero additional history writes. A new ID with a
   different role must reach `DEAD` with handler reason `EFFECT_CONFLICT`.
   Without a trusted target or enough evidence to reconstruct it, keep
   returning 503 and obtain independent recovery evidence.

### The ambiguous receipt

The split restore `010` and the third backup after intentional cleanup
had identical application data. For a target requiring the original history,
the gate rejected both. For the cleanup target, the gate rejected the old
`111` copy, accepted the cleaned backup and preserved zero history rows
through both retries. The targets model separate recovery objectives.
Selecting the older objective after a required deletion could resurrect data.
As in P08-10, a fresh Inbox delivery can store the payload again.

## Results and scope

Five PostgreSQL 16.16 runs each passed 35 subtests and the enclosing
end-to-end test. The control matrix produced **15 duplicates and 25 omissions
across 80 deliveries**. The guarded matrix accepted five intact copies and
replaced 35 mismatched copies. **All 40 finished with one required history
row and zero extra writes across 80 retries.** A separate 15 cases recovered
`001`, `011` or `101` from the verified Inbox without using the complete
archive for repair.

The [runner](../../scripts/check-postgres.mjs) always uses a disposable Docker
server for this experiment. It ignores `ACTIONS_TEST_DATABASE_URL`, runs
the server's own `pg_dump` and `pg_restore`, and keeps archives in memory.
Use the [P08-7 prerequisites](delivery.md#reproduce) and run
`npm run verify:p08-11` from the Actions root. The runs used Node.js 24.23.0,
local Actions 0.1.0, Outbox 0.5.0, Inbox 0.2.0 and Prisma 7.10.1.

The experiment uses data-only logical backups, matching pre-created schemas,
one event and an isolated staging database. The hashes assume consistent
PostgreSQL output settings and a trusted manifest. They cannot establish its
authenticity or freshness. A real recovery must also reconcile the interval
after the checkpoint, including deletions, and keep every other writer
offline until cutover. The in-process gate does not coordinate hosts.
[P08-12](catchup.md) recovers a batch of events and deletions after the
backup. Physical point-in-time recovery and external side effects remain
open. The shipped Actions schema and runtime are unchanged.
