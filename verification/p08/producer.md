# P08-17 · Can the producer recover its authority and outstanding work?

**A stale backup let an already revoked approval change a member and sent
an already published event a second time.** With the post-backup journal,
the restarted producer rejected that approval, left the sent event alone
and recovered the outstanding one. Both original execution receipts
replayed without another write.

[P08-16](generation.md) recovered the receiver and built a new producer
with a new grant deadline. Here the producer recovers the exact action
records, reviewer bindings, grant lifetimes and Outbox state that existed
on the lost server. The [source test](producer.integration.mjs) and
[recovery test](producer-restore.integration.mjs) run in separate processes.

## Protected state

The [fixture](producer.mjs) runs the Actions PostgreSQL store and the
[P08 issuance policy](candidate.mjs) under the restricted application role.
An active grant must match the member's tenant, member ID and generation.
The Outbox poller uses the integration fixture's administrative connection.
A separate local gate keeps both authorization and polling closed during
recovery. The gate never comes from the backup.

| Data                                      | What recovery checks                                                                                                        |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Members, grants, permissions              | Versions, role, generation UUIDs, grant revocation timestamp, absolute grant expiry and reviewer issuance                   |
| Actions, action events, approval bindings | Original IDs, business keys, input, policy versions, digests, deadlines, results, reviewers and complete transition history |
| Staged effects and Outbox                 | Original payloads and message IDs, claims, delivery status and timestamps                                                   |
| Three sequence positions                  | Next policy revision, reviewer issuance and action event ID, including an issuance above the safe JavaScript integer range  |

1. With writes paused, take a custom-format `pg_dump` of all eight tables
   on A. The dump includes eight actions and one pending Outbox event.
   Store the dump, its SHA-256 checksum, table hashes and sequence positions
   on independent PostgreSQL server B. Two five-second deadlines are live.
2. Row triggers capture changes in the writing transaction. A transactional
   counter orders them. Row images travel as PostgreSQL JSONB text so that
   `bigint` IDs and microsecond timestamps survive. The poller sends the
   first event. The host revokes an approval and a grant, reissues reviewer
   authority, changes a member generation, makes further decisions and
   executes another change.
3. Take a second quiet cut. B refuses connections for the first publication
   attempt. After reconnecting, store the ordered journal and target in
   a synchronous transaction. The [runner](../../scripts/check-postgres.mjs)
   removes A and its volume, kills B with `SIGKILL` and restarts B.
4. Use `pg_restore` on B to load the backup into a temporary schema.
   Transfer rows into a fresh host, preserving identities. Restore the
   journal in one transaction, requiring the prior state of each changed
   row to match. Suppress the fixture's revision and staging triggers
   during replay and keep foreign keys active. Restart the sequences,
   compare every table and counter, then open the gate in the same commit.
   Only after verifying recovery does the test read its saved client trace.

## Failure probes

The unguarded backup control runs in a separate schema. On the guarded
host, a missing entry, changed journal body, mismatched grant hash or
rewound counter leaves the baseline closed. A socket disconnect before
commit rolls back recovery. A retry supplies two copies of each entry in
reverse order. A second disconnect loses the successful commit response.
An independent session checks the committed transaction, and a fresh retry
validates the result without writing it again.

| Restored attempt                                                                 | Observed result                                                                          |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Pending, rejected or revoked action                                              | Three `APPROVAL_REQUIRED` responses                                                      |
| Revoked grant, expired grant or prior generation's still-live grant              | Three `FORBIDDEN` responses                                                              |
| Expired action with a live grant                                                 | `EXPIRED`                                                                                |
| Original approver with a new permission issuance                                 | `STALE_PLAN`                                                                             |
| Replacement grant trying to execute the old action                               | `NOT_FOUND`                                                                              |
| Completed before or after the backup                                             | Both execution receipts matched exactly. All table hashes and counters stayed unchanged. |
| Previously sent and outstanding Outbox events                                    | The poller published just the outstanding message with its original ID.                  |
| Valid approval, pending proposal after approval, fresh generation after approval | Three new executions, five distinct effects in total                                     |

The test compares every action deadline in milliseconds and every associated
grant expiry as PostgreSQL timestamp text. The database clock determines
when they expire. The replacement has the old member's role and version.
The old grant remains present and unrevoked, which isolates the generation
check. Fresh inserts consume the exact next sequence values.

## Reproduce and interpret

Follow the [delivery prerequisites](delivery.md#reproduce) and run
`npm run verify:p08-17`. On PostgreSQL 16.16 with `fsync` and
`synchronous_commit` enabled on B, one source test and seven recovery
tests passed, counting the enclosing test. **28 post-backup row changes**
reconstructed 11 actions. All nine unauthorized attempts failed. The run
used Node.js 24.23.0, the local Actions build, Outbox 0.5.0 and Prisma 7.10.1.

This experiment protects a completed recovery point. The source pauses
writes at both cuts and waits for B to accept the complete journal before
the simulated loss. A failure during the publication outage could still
lose local work. B is trusted, both containers share one host, and the
application schema and policy code are supplied by the fixture. The test
covers the P08 research binding table and the row changes listed here.
It does not implement continuous replication after promotion, general
schema migration, or deduplication by an external recipient.
