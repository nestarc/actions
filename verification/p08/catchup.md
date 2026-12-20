# P08-12 · Recovering 100 effects and preserving subsequent deletions

**All 100 post-backup actions were accounted for.** The restored receiver
kept 80 of their history rows and honored the other 20 deletions. It also
removed one obsolete row imported from the backup. After two interrupted
recovery attempts and 306 HTTP retries, every required history row was
present once. No retired payload appeared in the reopened Inbox.

## Why replaying the messages failed

The [sender](batch-sender.mjs) proposed, approved and executed a role change
for each of 102 different members. Each execution staged an Outbox event in
the same transaction. The real Outbox poller delivered the messages over
loopback HTTP to the [Inbox handler](effect-receipts.md). The experiment
took a [logical backup](restore.md) after the first two completions.

After the next 100 completions, three messages arrived again with their
original IDs and with replacement IDs. The replacement IDs added three
Inbox completions without additional history writes. Cleanup then deleted
one history row from the original two and every fifth row from the next 100. It also removed their 23 Inbox records. All effect receipts survived.

| Receiver state in one run                    | History | Effect receipts | Inbox | What happened                                                |
| -------------------------------------------- | ------: | --------------: | ----: | ------------------------------------------------------------ |
| Backup                                       |       2 |               2 |     2 | Both original rows existed at backup time.                   |
| Just before cleanup                          |     102 |             102 |   105 | Three messages had an extra Inbox ID.                        |
| Required recovery point                      |      81 |             102 |    82 | Cleanup removed 21 histories and 23 Inbox rows.              |
| Restore and poll Outbox                      |       2 |               2 |     2 | All messages were already `SENT`. The poll published zero.   |
| Restore and resend the 100 original messages |     102 |             102 |   102 | One stale row survived and 20 deleted rows returned.         |
| Recover from the journal                     |      81 |             102 |    82 | All three table digests matched the original recovery point. |
| After 306 retries                            |      81 |             102 |   163 | The 81 live keys acquired one additional Inbox ID each.      |

Each control started from a fresh restore. A further control bypassed the
deletion check on a recovered copy. The receipt prevented a second history
write, but Inbox stored the deleted payload under a new message ID.

## What the journal records

PostgreSQL triggers start capturing changes at the quiet backup boundary.
The [capture code](journal.mjs) updates one counter row and writes an event
inside the transaction that completes the Inbox record or deletes history.
A rollback also rolls back the position increment. In each run the stream
contains 124 entries.

| Operation | Entries | Data used during recovery                                                        |
| --------- | ------: | -------------------------------------------------------------------------------- |
| `apply`   |     100 | History, receipt and completed Inbox rows, including original IDs and timestamps |
| `copy`    |       3 | A new Inbox completion for a previously applied effect                           |
| `retire`  |      21 | The stable business key and fingerprint of an intentional deletion               |

The driver copies committed events into a separate PostgreSQL database
twice, first after the 100 new effects and again after cleanup. It pins the
expected last position, a SHA-256 digest of the base archive digest and
ordered events, and the three target table digests from the quiet source.
The source database is then dropped. The test checks its absence in
`pg_database`. The recovery code receives the restored base, trusted
metadata and archived records. Original messages remain available to
the test for an independent comparison and redelivery.

## Recovery and reopening

1. Keep the restored database isolated. While the gate is closed, requests
   receive HTTP 503 before Inbox acceptance.
2. Require every position from 1 through the independently pinned end.
   Collapse identical copies and sort by position. Check the stream digest.
   A missing middle event, missing last deletion, conflicting duplicate,
   altered body or out-of-range position kept the gate closed. All 124
   entries delivered twice in reverse order recovered successfully.
3. [Resolve the final state](catchup.mjs) for each
   `(tenant_id, action_id, effect_type)` before inserting any history.
   Remove retired base data and omit retired post-backup rows and copies.
   Retain every receipt. Under write-conflicting locks, accept the verified
   base or the already recovered target. Update all three tables in one
   transaction and compare their complete contents with the target before
   commit. Check again before opening.
4. Rebuild the deletion index from the verified stream on each recovery
   attempt. Check it before Inbox acceptance. A matching retired key returns
   HTTP 204 without storing a payload. Changed content under that key returns
   HTTP 409. Other messages go through the original Inbox handler.

The history trigger counts 82 committed inserts in the recovered database.
Two came from the initial restore, including the obsolete row removed while
offline. The other 80 came from recovery. The counter and exact history
contents stayed unchanged through retries. An independent check compares
the live action IDs, tenants, members, roles and message IDs with the
original deliveries minus the recorded deletion requests.

## Additional failures

| Interruption                        | Evidence                                                                                                                                                                                 | Retry                                                                |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| SQL error while restoring Inbox     | A trigger saw 81 history rows, 102 receipts and one remaining base Inbox row. The transaction rolled back to the exact base.                                                             | A fresh attempt completed the reconstruction.                        |
| Connection lost before commit       | Another backend saw the base while the writer saw the full target. PostgreSQL reported the transaction aborted.                                                                          | The next attempt reconstructed the target.                           |
| Connection lost after server commit | The client socket was paused before sending `COMMIT`. A second backend verified the committed transaction and target before disconnection. The client received zero completion messages. | A fresh gate verified the journal and target and skipped the writes. |

The [socket faults](catchup-faults.mjs) occur consecutively on one restored
database. The [test](catchup.integration.mjs) then redelivers the 102 messages
twice with their original IDs and once with new IDs. It reverses the first
101 and delays the final retired message until after the others, plus
250 ms. Per run, 162 copies hit existing Inbox IDs, 81 received new IDs,
and 63 retired copies stopped before Inbox. A separate changed-content
delivery for a retired key returned 409.

## Reproduce and interpret the results

Five fresh containers each passed seven subtests and their enclosing
end-to-end test. Across the five runs, the two-disconnect case delivered
1,530 retries. The receiver suppressed all 315 copies for retired keys
before Inbox acceptance. Checks found zero duplicate or missing history
rows and zero retired payloads after reopening.

Follow the [P08-7 prerequisites](delivery.md#reproduce) and run
`npm run verify:p08-12`. The runner starts disposable PostgreSQL in Docker
regardless of `ACTIONS_TEST_DATABASE_URL`. The runs use Node.js 24.23.0,
PostgreSQL 16.16, local Actions 0.1.0, Outbox 0.5.0, Inbox 0.2.0 and
Prisma 7.10.1. The published Actions runtime and schema are unchanged.

- **The archive has a separate database on the same server.** The experiment
  covers loss of the receiver database. It assumes the backup, trusted
  metadata and complete independent journal survive. Copying the stream
  is asynchronous. A failure before archival can leave an unrecoverable gap.
  [P08-13](durability.md) separates the servers and tests when the
  receiver can safely acknowledge delivery.
- **Deletion here applies to the live receiver.** The archive contains
  original event bodies and the old backup includes a subsequently deleted
  row. Those copies need their own access and retention policies.
- The experiment uses one tenant, one effect type, a closed interval and
  deletions recorded after the backup. A longer-lived system must carry
  earlier deletion markers forward and capture updates after reopening.
  The recovery retries here precede reopening. New traffic changes Inbox
  contents and requires a new recovery point.
- The gate runs in one process. Coordinating multiple hosts, concurrent
  writes during checkpoint selection, physical server loss and irreversible
  external effects remain open.
