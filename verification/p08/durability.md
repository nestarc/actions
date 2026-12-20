# P08-13 · When can a receiver acknowledge a recoverable effect?

**Wait until the independent archive commits a complete recovery point
covering the request.** Returning HTTP 204 after only the receiver commit
lost two of five acknowledged changes when replication stopped at three.
Waiting for the second PostgreSQL server protected all 105 acknowledged
changes in the same run. One additional change survived even though the
publisher lost the HTTP response.

## Success criterion

The [publisher](durability.integration.mjs) observes delivery over loopback HTTP.
A success is a complete HTTP 204 received by that publisher. The experiment
also checks the real Outbox state. A success on the Actions execution API,
a receiver-side Inbox completion or a response seen only by the relay is
insufficient evidence of successful delivery to the publisher.

For each stream, let **A** be the set of action IDs for which the publisher
received 204 and **R** the set restored from the archive. The test requires
**A ⊆ R** and one matching history row per recovered key. It checks tenant,
action ID, message ID, member, role, receipt and completed Inbox linkage.
A lost answer can leave the caller uncertain about a committed operation,
so **R** can contain additional keys. Retries must preserve the action ID.

## Two servers and a fresh recovery process

The [runner](../../scripts/check-postgres.mjs) starts two PostgreSQL 16
containers with separate data volumes and loopback ports. The test checks
their distinct PostgreSQL system identifiers. The servers have separate responsibilities.

- **Server A** hosts the Actions sender, Outbox and isolated receiver databases.
  The receiver commits history, an effect receipt, Inbox completion and a
  [journal entry](journal.mjs) in a single local transaction.
- **Server B** holds an initial `pg_dump` archive per stream, the ordered
  events and the latest committed recovery metadata. The experiment checks
  `fsync=on` and `synchronous_commit=on` on B.

The source fixtures drop their temporary databases at the end of each
schedule without flushing any outstanding events. The runner removes A
and its data volume, kills B with `SIGKILL` and restarts B with its surviving
volume. A new Node.js process checks B's system identifier and changed
postmaster start time.

[Recovery](durable-restore.integration.mjs) loads the base and journal from B into
fresh databases on B using `pg_restore` and the [P08-12 rules](catchup.md).
All eight streams are reconstructed before reading a private file of caller
observations. Only the final comparison and test retries use that file.
The runner removes the file and the remaining test container at exit.

## Acknowledgement protocol

1. Take one `REPEATABLE READ` snapshot of the local stream position, event
   bodies and hashes of history, receipts and Inbox. Check that the current
   request has a matching completed event. Repeat this check on local
   duplicates, including deliveries that previously received HTTP 503.
2. The [archive writer](durable-archive.mjs) locks B's recovery point for the
   stream. The incoming snapshot must extend the committed prefix or exactly
   match it. Check the base identity, all positions through the promised end,
   the digest of the old prefix and the digest of the full stream.
3. Insert the missing suffix, read back the stored entries and verify their
   contents. Commit the events and new recovery metadata together on B with
   synchronous commit enabled. An identical retry can confirm existing data.
   A delayed update cannot move the recovery point backwards.
4. Release HTTP 204 only after the archive commit returns successfully. If
   publication is blocked, the request waits. A lock timeout, unavailable
   archive or lost commit response returns HTTP 503. Retrying with the same
   identity checks the archive again without repeating the local effect.

The negative checks also present an older recovery point, a stream missing
position 42 and an altered prefix with a recomputed digest. Each failed and
the stored 100-event stream stayed intact.

## Results per run

| Schedule                                  | Unique IDs with observed 204 | Restored | Observation                                                                              |
| ----------------------------------------- | ---------------------------: | -------: | ---------------------------------------------------------------------------------------- |
| Local acknowledgement control             |                            5 |        3 | The last two changes never reached B.                                                    |
| Confirmed batch with an unreplicated tail |                          100 |      100 | Local change 101 received 503 and was absent after recovery.                             |
| Archive unavailable                       |                            1 |        1 | Both the original and the local duplicate received 503. Retry succeeded when B returned. |
| Archive lock released                     |                            1 |        1 | The receiver waited for B before replying.                                               |
| Archive lock timeout                      |                            1 |        1 | The first attempt received 503. Retry succeeded.                                         |
| Connection lost before B committed        |                            1 |        1 | B aborted. Retry published the missing event.                                            |
| B committed but the SQL response was lost |                            1 |        1 | Retry verified the existing event.                                                       |
| HTTP response lost after both commits     |                            0 |        1 | The source disappeared before any retry.                                                 |

In the outage schedule, B refused new sessions to its archive database.
The lag schedules blocked the application writer on a PostgreSQL row lock.
The test observed the blocking backend with `pg_blocking_pids`, one committed
local history row, zero archived entries and a pending HTTP request. The
timeout was three seconds. These schedules exercise application-level
replication. The experiment does not configure a PostgreSQL WAL standby.

For [connection loss](catchup-faults.mjs), an independent session checked the
actual transaction ID with `pg_xact_status`. In the committed case the test
paused the writer's socket before sending `COMMIT`, observed the event from
the other session and disconnected the writer with zero completion messages.
For HTTP loss the relay read a complete 204 before dropping the connection.
The publisher observed a reset and Outbox remained pending.

After recovery the test retries one recovered action in each stream using
the original message ID and a replacement ID. Both paths write zero new
history rows. For the HTTP-loss case this is the first opportunity to retry.

## Reproduce and interpret the scope

Five runs used ten fresh containers. Each run passed nine source tests
including the enclosing test, then one separate recovery test. Across the
five runs the local control lost 10 of 25 acknowledged changes. The
confirmed streams recovered **all 525 acknowledged changes** and five
additional changes whose HTTP responses were lost. The control deliberately
withheld two events per run. Its loss count is specific to that schedule.

Follow the [delivery prerequisites](delivery.md#reproduce) and run
`npm run verify:p08-13`. This command always creates its own test servers.
The runs used Node.js 24.23.0, PostgreSQL 16.16, local Actions 0.1.0,
Outbox 0.5.0, Inbox 0.2.0 and Prisma 7.10.1.

- The guarantee depends on B retaining the verified base, complete stream
  and committed metadata. Both containers run on one Docker host. Loss of
  both volumes, an older replacement of B or corruption of the trusted
  archive are outside the experiment.
- This is a delivery acknowledgement rule. During an outage A can commit
  and expose a local change before a 503. That change can disappear with A.
  [P08-14](visibility.md) tests a separate rule for recoverable reads with
  eight concurrent workers and a view restricted to confirmed values.
- Each stream starts with an empty base and serializes valid deliveries for
  one effect type. The fixture hashes the full state and reads the entire
  prefix on each confirmation. It assumes all relevant mutations are captured.
  Concurrent writers, deletion acknowledgements, failover to a new archive,
  and nontransactional external effects require separate tests.
- The test does not change the published Actions runtime or schema.
