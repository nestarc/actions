# P08-15 · Can recovery preserve the last confirmed member revision?

**Yes, in the tested schedules.** After losing the source, the reader got
the same five members with identical versions, roles and action IDs. The two
confirmed deletions still returned HTTP 404. Replaying the original backup
against a control table that ignored versions overwrote all five live rows
and brought both deleted members back.

## What the reader should recover

[P08-14](visibility.md) kept each action as a separate history entry.
Here the stable key is `(tenant_id, member_id)`. Multiple actions can change
the same key. The [sender](revision-sender.mjs) changes seven members from
`admin` at v1 to `member` at v2 and back to `admin` at v3. Comparing only
the role would miss a rollback from v3 to v1.

For each previously observed row, the recovered version must be at least
as high. If it is equal, every returned field must match. A higher version
can be a deletion. In the final schedule the last public read includes all
confirmed changes. Recovery must match that read exactly and retain the
versions of both confirmed deletions internally.

| Member         | Last local revision on A | Last archived revision on B | Last public read and recovery |
| -------------- | ------------------------ | --------------------------- | ----------------------------- |
| `keep`         | v4 member                | v4 member                   | v4 member                     |
| `raced`        | v5 deleted               | v5 deleted                  | HTTP 404, v5 retained         |
| `retire`       | v4 deleted               | v4 deleted                  | HTTP 404, v4 retained         |
| `held-edit`    | v4 member                | v4 member                   | v3 admin                      |
| `held-delete`  | v4 deleted               | v4 deleted                  | v3 admin                      |
| `local-edit`   | v4 member                | v3 admin                    | v3 admin                      |
| `local-delete` | v4 deleted               | v3 admin                    | v3 admin                      |

The last two deletion requests in the table never reached a confirmed
decision. Their previous confirmed versions stayed visible throughout.

## Processing and publication

1. The example Actions service proposes, approves and executes the role
   changes. A trigger records the revision in Outbox in that transaction.
   The example supports role changes only. A separate host SQL statement
   removes a member and grant and queues the deletion in the same write.
   The real Outbox poller supplies the messages to the test driver.
2. [Inbox workers](revision-inbox.mjs) call a [PostgreSQL function](revision-state.mjs)
   that locks the current row with `FOR UPDATE`. It applies only the next
   version. An older version is stale. At the current version an exact retry
   is a duplicate and different content or action identity is a conflict.
   A missing predecessor yields a gap. A deletion retains the key, version
   and action ID with a null role. It permanently closes the key to further
   changes, even ones carrying a higher version.
3. A nonempty logical backup stores the seven v1 rows as JSON on B. From
   then on, a trigger appends revisions with a transactional stream counter.
   The test checks that each applied post-backup event and its completed
   Inbox row have the same PostgreSQL transaction ID.
4. A [repeatable-read snapshot](revision-archive.mjs) checks the local rows
   against replay of the base and ordered journal. B stores a complete prefix
   under a row lock. A separate transaction on B verifies the candidate and
   records the exact prefix approved for publication. A delayed decision for
   an older batch fails. Local publication reads that decision from B,
   locks the local publication position, and atomically updates the public
   rows, deletion markers and position. Older publishers cannot move it back.
5. A dedicated read account sees only live rows in the confirmed view. At
   17 checkpoints the [reader](revision-reader.mjs) checks the HTTP list,
   count, each member's detail and an unknown ID. The [source test](revision.integration.mjs)
   checks values against the actual sender messages and verifies the hidden
   deletion markers separately.

After the seven-row base, A committed 22 changes. B archived 20 and approved
18 for publication. Replaying all 20 into the public view would expose one
unconfirmed edit and hide a member whose deletion was still pending.

## Failure schedules

- While a v4 update holds the member lock, v5 deletion waits and B refuses
  connections. A premature copy of v5 already returned a gap. With v4
  committed, the waiting delivery applies v5. Both were private during the
  outage.
- On a second member, v4 deletion holds the lock while a v2 update waits.
  The archive writer loses its connection before commit. After the deletion
  commits, the older update returns stale. Both races check the blocking
  backend with `pg_blocking_pids`.
- A publisher that read position 14 resumes after position 18 is public.
  Retrying the older archive write, confirmation and local publication
  leaves the newer revisions and both deletion markers intact.
- [Connection cuts](catchup-faults.mjs) cover both sides of the archive,
  confirmation, local publication and recovery commits. An independent
  backend checks the transaction outcome with `pg_xact_status`. The
  disconnected client receives zero commit responses.

## Recovery and replay

The [runner](../../scripts/check-postgres.mjs) removes A and its volume,
kills B with `SIGKILL` and restarts B with its retained volume. A
[new process](revision-restore.integration.mjs) reads B and rebuilds a fresh
receiver database on B. The base digest, sequence continuity, journal
digests and per-member revision order are checked before exposing data.
The test also rejects copies with missing deletion events, a version gap
or a new change after a terminal deletion.

Recovery computes two sets of latest rows. The private state includes
every archived revision through position 20. Public state ends at 18.
Only final rows enter the corresponding tables. Recovery rolls back once
before commit, then loses a successful commit reply. A retry verifies the
stored result. The public view remains empty before the recovery commit.
The separate client trace is opened only after the new reader obtains its
results.

Each run then submits all 27 archived revisions in reverse order plus six
additional conflict, stale deletion and recreation attempts. Each delivery
has a fresh Inbox message ID. After each one, the test checks private and
published rows as well as every HTTP endpoint. The journal must also remain
unchanged at the end.

| Result per run                             | Count |
| ------------------------------------------ | ----: |
| Stale revision                             |    21 |
| Exact duplicate of a private head          |     7 |
| Same version with conflicting content      |     3 |
| Newer write to a retired key               |     2 |
| Overwritten live rows or revived deletions |     0 |

The negative control starts with the live rows in a temporary PostgreSQL
table and omits the two deletion markers. It applies the v1 backup with
unconditional upserts. These seven stale writes demonstrate the failure
mode under this schedule.

## Reproduce and interpret the result

Five runs used ten fresh containers. Each passed five source tests and
four recovery tests, including the enclosing tests. Across 85 public
checkpoints, 25 final live rows matched the last read exactly and ten
confirmed deletions stayed absent. None of 165 subsequent deliveries
overwrote a live member or revived a deletion. In the control table the
same late v1 data overwrote 25 live rows and revived ten deleted rows.

Follow the [delivery prerequisites](delivery.md#reproduce) and run
`npm run verify:p08-15`. This command creates two disposable PostgreSQL
servers. The runs used Node.js 24.23.0, PostgreSQL 16.16, Actions 0.1.0,
Outbox 0.5.0, Inbox 0.2.0 and Prisma 7.10.1.

- B's confirmed position is authoritative. If a decision commits on B
  immediately before losing A, recovery may include a newer confirmed
  change than the user's last read. This schedule reconciles lost decision
  replies before losing A. Only prepared changes remain outstanding.
- The test assumes one trusted writer of business revisions, one tenant, a
  fixed set of member keys and a surviving archive. Both PostgreSQL servers
  share a Docker host. Archive rollback and loss of both volumes are outside
  this experiment.
- The deletion rule is permanent for each key. The private journal and
  backup still contain old values. Logical deletion here makes no claim
  about physical erasure or allowing a member ID to be reused.
- Gap and conflict outcomes complete the individual Inbox delivery without
  changing business state. The test supplies a separate delivery after a
  gap. Automatic gap repair, producer recovery and restoring Inbox receipts
  are outside the experiment. The shipped Actions runtime and schema are
  unchanged.

[P08-16](generation.md) tests reuse after a confirmed deletion by assigning
a fresh generation ID, resetting the version and issuing a new grant.
