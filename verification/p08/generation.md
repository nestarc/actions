# P08-16 · Can a deleted member ID safely be reused after recovery?

**The same tenant and member ID went through four lifetimes.** Restoring
the first lifetime's administrator backup recovered the third lifetime's
confirmed administrator. Old grants, approved actions and delayed messages
could not change the new member in the tested schedules. The recovered
host then retired that member and created a fourth one.

The most revealing case is a delayed **v3** message reaching a **v2**
administrator. It has exactly the next version. The first lifetime's v3
would demote the member. The second lifetime's v3 would delete it. A control
that checked only the member key and version accepted both.

## Identity and authorization

[P08-15](revision.md) treated deletion as permanent. Here each creation
gets two UUIDs from PostgreSQL. The `generationId` names one lifetime of
`(tenantId, memberId)`. The `grantId` identifies the delegation for that
lifetime. The public generation ID carries no authority on its own.

| Lifetime             | Ordered events for the same member                  | Purpose                                                                     |
| -------------------- | --------------------------------------------------- | --------------------------------------------------------------------------- |
| First                | v1 member, v2 admin, v3 member, v4 admin, v5 delete | Back up v2 with its real grant. Retain a v1 approval for a delayed attempt. |
| Second               | v1 member, v2 admin, v3 delete                      | Reuse the ID and role. Retain a delayed deletion and approval.              |
| Third                | v1 member, v2 admin                                 | Lose the source. Recover v2 and check the exact generation and action ID.   |
| Third after recovery | v3 member, v4 delete                                | Execute a fresh approved change and retire the restored lifetime.           |
| Fourth               | v1 member, v2 admin                                 | Verify that old generations and grants remain unusable after another reset. |

The [host](generation-sender.mjs) performs creation and retirement in SQL.
A trigger stages the Outbox event in the same transaction. Role changes use
the Actions example with the P08 issuance policy. A PostgreSQL row security
policy restricts the application to grants matching the current tenant,
member, generation and grant ID. The test explicitly reinserts unexpired
old grants. It tries a fresh proposal, execution under the old actor and
an attempt to execute the same prior approval under the new grant. It
checks that the member, proposals, action events and Outbox stay unchanged.

The [receiver](generation-state.mjs) stores a stable row per business key.
Each Inbox worker locks that row with `FOR UPDATE`. It checks generation,
predecessor and grant before accepting an in-generation version increment.
Only a retired predecessor can lead to a new lifetime, which must name that
predecessor, begin at v1 with role `member` and use both a fresh generation
and a fresh grant. A retained registry enforces uniqueness across all four
lifetimes. UUIDs are never ordered to determine which lifetime came later.

The write probe inserts a row only when the supplied authenticated binding
matches both private and published member rows and both have the admin
role. The query locks the matching rows for the duration of the write.
A private retirement blocks the previous grant even if the last confirmed
view still shows the old member. A private promotion alone grants no access.
The read-only [HTTP probes](generation-probes.mjs) check the list, count
and member detail. Responses exclude grant IDs.

## Concurrency and source loss

In the [source test](generation.integration.mjs), a copy of the second creation
arrives before the first deletion and is rejected. The original creation
then waits on the deletion's row lock while the archive refuses connections.
In another race a delayed first-generation promotion waits behind the third
creation. Both waits are observed through `pg_blocking_pids`.

The [archive protocol](generation-archive.mjs) retains the nonempty
`pg_dump` backup of the receiver's member and grant tables, a logical
snapshot for comparison, the ordered journal and a separate publication
decision. The source loses a decision commit reply. An older publisher
resumes after a newer generation is visible. Its position cannot move the
view back, even when the role and member version coincide.

The [runner](../../scripts/check-postgres.mjs) removes server A and its
volume, kills B with `SIGKILL` and restarts B on its own volume. A new
process starts [recovery](generation-restore.integration.mjs) in an isolated
database on B.

1. Verify the backup checksum and use `pg_restore` to load the old v2 admin
   and its initial grant. The publication table is empty. Neither the old
   nor the current grant can write.
2. Deliberately substitute the third grant ID into the restored registry.
   Recovery must reject this mixed state. Restore the original binding.
3. Check the snapshot and all eight post-backup events. A JavaScript replay
   validates generation transitions independently of the SQL function.
   Apply the same events in PostgreSQL and compare the final state, full
   grant registry and journal before committing publication.
4. Disconnect once before commit, verify that the baseline is still private,
   then lose a successful commit reply. Retry and verify that the result is
   unchanged. Only after recovery does the test open the private trace of
   observed responses and saved messages.
5. Reconstruct a fresh Actions host from the verified current member and
   grant ID. The test supplies a new one-hour expiry. It does not recover
   the original authorization deadline. Reinsert stale grants and attempt
   old actions again. The first two lifetimes' action records are absent
   on this host. An approval
   created on the recovered host is tested across the next retirement.

## Replay results per run

Each replay uses a fresh Inbox message ID. Each old grant is tried with its
original generation and again with the new public generation ID. A separate
probe uses the old grant ID in a next-version deletion naming the current
generation. Each phase also requires a successful current-grant write.

| Phase                         | Prior messages rejected | Prior grant writes rejected | Wrong-grant deletions rejected |
| ----------------------------- | ----------------------: | --------------------------: | -----------------------------: |
| Third lifetime before loss    |                       8 |                           4 |                              2 |
| Third lifetime after recovery |                       8 |                           4 |                              2 |
| Fourth lifetime after reuse   |                      12 |                           6 |                              3 |
| Total                         |                      28 |                          14 |                              7 |

The test checks the underlying state, HTTP responses and journal position.
It also tries reissuing each prior generation ID and each prior grant ID
after recovery. The control runs on a temporary copy of the recovered
member. An old grant matched by business key alone permits a write. Resetting
the copy to v2 before each test also allows the old v3 demotion and deletion.

## Reproduction and limits

Five runs used ten new containers. Each passed four source tests and
five recovery tests, including the enclosing tests. The three replay
phases per run blocked **140 prior messages, 70 grant write attempts and
35 wrong-grant deletions** in aggregate. All 15 corresponding writes with
the active grant succeeded. No prior grant made a successful write in
these phases. The temporary control accepted all 15 unsafe changes.

Follow the [delivery prerequisites](delivery.md#reproduce) and run
`npm run verify:p08-16`. The command starts two disposable PostgreSQL
containers. The runs used Node.js 24.23.0, PostgreSQL 16.16, local Actions
0.1.0, Outbox 0.5.0, Inbox 0.2.0 and Prisma 7.10.1.

- This is a bounded test for one tenant, one member key and one trusted
  lifecycle producer. The sender serializes issuance. The test assumes
  authenticated grants and trustworthy event origin. It exercises delayed
  and misbound events, without modelling producer impersonation.
- The backup covers receiver membership and grants. It excludes the
  producer's Actions history, pending transport work, Inbox receipts and
  the test write counters. An early creation needs another delivery once
  its predecessor is retired. The test supplies that delivery.
- Both servers share a Docker host. B keeps its complete registry, history
  and decision. An older archive promoted during failover, deletion of
  registry history or loss of both volumes would require further work.
- The production Actions runtime, SQL and package contents are unchanged.
