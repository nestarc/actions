# Actions verification

**Verification policy (2026-12-20).** Nestarc has stopped adopting Rattle and AnTT.
Use the [frozen P08 replay](p08/frozen/README.md) for new work.
Run all 23 stages from the Actions root with `npm run verify:p08:all`.
The suite checks the reviewed JSONL paths and expectations against SHA-256
and compares actual observations at the recorded steps. It uses Node.js
and disposable PostgreSQL servers without Rattle or AnTT.

The original proof sources, experiments, counterexamples and reports remain
available. Historical npm commands in the proof directories refer to
`b2308be`. The current P08-3 and P08-22 commands run finite JavaScript
checks. See the [run record](p08/frozen/results.json) for current evidence.

- [P01–P07 evidence guide](approval-rules.md) maps each rule
  to the implementation, a PostgreSQL observation and any related AnTT claim.
- [0.2.0 final report](releases/0.2.0.md) records the released artifact,
  the CI checks and the conditions for upgrading.

## P08 · Can a reissued permission revive an old approval?

**Host policy.** When a person approves a role change, their permission
to approve that change must remain valid until execution. Once withdrawn, that
approval can never authorize a new commit, even if the same person regains the
same permission. A fresh proposal and approval can still succeed.

## Completion and scope

All 23 research stages have reproducible results. The [completion report](p08/completion.md)
lists the fault controls, assumptions and release boundary. Version 0.2.0
includes an optional [approval binding and migration](p08/adoption.md).
Replication, receiver recovery and external delivery remain research fixtures.

| Stage                             | What the experiment established                                                                               | Reproduce               |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------- |
| [P08](#finding)                   | A new issuance ID distinguishes a regrant from continued authority.                                           | `npm run verify:p08`    |
| [P08-2](p08/concurrency.md)       | Permission row locks order execution and withdrawal in PostgreSQL.                                            | `npm run verify:p08-2`  |
| [P08-3](p08/antt/README.md)       | The JS model checks all reachable approval states and two weakened guards.                                    | `npm run verify:p08-3`  |
| [P08-4](p08/refinement.md)        | Actions and PostgreSQL matched 232 generated paths and 1,333 observations.                                    | `npm run verify:p08-4`  |
| [P08-5](p08/workers.md)           | Up to 20 workers on one approval committed at most one role change.                                           | `npm run verify:p08-5`  |
| [P08-6](p08/recovery.md)          | Retrying one action ID recovered after worker loss or a lost commit response.                                 | `npm run verify:p08-6`  |
| [P08-7](p08/delivery.md)          | Inbox recognized completed messages after a lost HTTP response.                                               | `npm run verify:p08-7`  |
| [P08-8](p08/retention.md)         | Payload cleanup preserved deduplication. Receipt deletion allowed a second write.                             | `npm run verify:p08-8`  |
| [P08-9](p08/effects.md)           | A retained business key covered new message IDs and deleted Inbox receipts.                                   | `npm run verify:p08-9`  |
| [P08-10](p08/effect-receipts.md)  | A separate key and fingerprint distinguished retries from conflicting content after receiver cleanup.         | `npm run verify:p08-10` |
| [P08-11](p08/restore.md)          | Checking restored data against a trusted recovery point blocked both duplicates and omissions.                | `npm run verify:p08-11` |
| [P08-12](p08/catchup.md)          | An independent journal recovered 100 post-backup effects and preserved 21 deletions across retries.           | `npm run verify:p08-12` |
| [P08-13](p08/durability.md)       | A second PostgreSQL server recovered every effect acknowledged after its archive commit.                      | `npm run verify:p08-13` |
| [P08-14](p08/visibility.md)       | With eight concurrent workers, every row served from the confirmed view survived source loss.                 | `npm run verify:p08-14` |
| [P08-15](p08/revision.md)         | Member versions and deletion markers preserved the last confirmed view across recovery and replay.            | `npm run verify:p08-15` |
| [P08-16](p08/generation.md)       | Generation-bound grants and messages isolated four lifetimes of a reused member ID across restore.            | `npm run verify:p08-16` |
| [P08-17](p08/producer.md)         | Restored 11 producer actions with their grants, deadlines, approvals and Outbox state.                        | `npm run verify:p08-17` |
| [P08-18](p08/failover.md#p08-18)  | A standby with missing or altered history could not replace the primary.                                      | `npm run verify:p08-18` |
| [P08-19](p08/failover.md#p08-19)  | An epoch and witness lock blocked stale writers, including after ownership returned to A.                     | `npm run verify:p08-19` |
| [P08-20](p08/gaps.md)             | A separate producer seal identified an entirely missing suffix of five events.                                | `npm run verify:p08-20` |
| [P08-21](p08/external.md)         | Keyed provider retries recovered six lost results. Blind retries repeated all three kinds of effect.          | `npm run verify:p08-21` |
| [P08-22](p08/lifecycle/README.md) | Finite examples exercise the 25 historical claims, 10 witnesses and eight weakened rules.                     | `npm run verify:p08-22` |
| [P08-23](p08/adoption.md)         | Installed the packed build, migrated a v1 ledger, quarantined legacy messages and checked Prisma integration. | `npm run verify:p08-23` |

P08 through P08-6 cover authorization, execution and retries. P08-7 through
P08-12 follow delivery, retention and recovery. P08-13 through P08-16 test
durable acknowledgements, public reads, revisions and key reuse. P08-17
through P08-23 test producer recovery, failover, repair, external effects
and local adoption. The [lifecycle guide](p08/frozen/lifecycle/README.md)
maps finite checks to the archived claims. The PostgreSQL tests exercise
selected schedules.

## Finding

In the [role-change example at v0.1.0](https://github.com/nestarc/actions/blob/v0.1.0/examples/role-change.cjs), approve a
promotion from `member` to `admin`. Delete the approver's `members.approveRole`
permission, then grant it again in a separate transaction. Keep the tenant,
approver ID, action ID and permission name unchanged. Execute the original action.

| Policy                  | Result       | Stored state | Role changes | Outbox rows | Execution events |
| ----------------------- | ------------ | ------------ | -----------: | ----------: | ---------------: |
| Original v0.1.0 example | `COMMIT`     | `executed`   |            1 |           1 |                1 |
| v0.2.0 example          | `STALE_PLAN` | `approved`   |            0 |           0 |                0 |
| Permission revision     | `STALE_PLAN` | `approved`   |            0 |           0 |                0 |
| Permission issuance ID  | `STALE_PLAN` | `approved`   |            0 |           0 |                0 |

The original example checked whether the approver had permission. Its policy
version covers the delegation, principal and agent. The [service](../src/core/engine.ts)
records that version at proposal time, before the approver is known. Extending
the version only at approval would invalidate otherwise valid proposals.

Both [experimental policies](p08/candidate.mjs) record the approver ID and a
permission key per tenant and action during approval. They use the approval
transaction and the example's permission locks. At execution, an absent
permission yields `FORBIDDEN`. A missing or mismatched binding yields
`STALE_PLAN`. The host must request fresh intent and a new business key.
The [v0.2.0 example](../examples/role-change.cjs) uses a UUID and
the optional binding table from migration 003.

**Which key to use?** The example changes the revision on every update.
Writing the same value to an unrelated field invalidated the revision-based
approval. With an issuance ID, the same update preserved the approval. Both
policies blocked the old approval after two withdrawals and reissues, even
after a fresh action was approved. Only the fresh action committed.

Prefer the issuance ID for this rule if every regrant gets a new ID. In this
fixture withdrawal deletes a row and reissue inserts a row with a generated ID.
A host that toggles an active flag on an existing row would need to rotate the
ID on reactivation. Existing approvals without a recorded key need a migration
or reapproval policy.

## Reproduce

Use the Node.js version in [`.nvmrc`](../.nvmrc) from the repository root.
Both CI jobs run the first command before installation. It checks the P08
models, pinned inputs and expectations without npm packages or a database.

```sh
node --test
npm ci --strict-peer-deps --ignore-scripts
npm test
npm run verify:p08
```

`npm test` builds the package and runs its unit tests. The last command
builds Actions, runs the baseline model and starts the PostgreSQL comparison. The [runner](../scripts/check-postgres.mjs)
uses a disposable PostgreSQL 16 Docker container by default. If you set
`ACTIONS_TEST_DATABASE_URL`, use a disposable local database with a database
name, no URL parameters and an administrative test account. The fixture creates
and drops schemas and roles. P08-11 through P08-21 and P08-23 always start
their own containers. See the [full replay](p08/frozen/README.md#reproduce)
for prerequisites, evidence export and independent hash checks.

The original v0.1.0 comparison passed 46 of 47 database tests. The v0.2.0
build passes all 47 and both model tests. Every mismatch fails the command.
The [P08-4 control](p08/refinement.md) still reproduces the old failure
by explicitly selecting the legacy execution check.

## What the comparison covers

The [TypeScript model](p08/model.mts) starts after approval and finds one shortest
history for each reachable combination. Each cell gives the expected outcome of
the next `execute` call. `COMMIT` and `REPLAY` are experiment labels.

| Action state                | Original permission | Withdrawn           | Reissued            |
| --------------------------- | ------------------- | ------------------- | ------------------- |
| Approved                    | `COMMIT`            | `FORBIDDEN`         | `STALE_PLAN`        |
| Approval explicitly revoked | `APPROVAL_REQUIRED` | `APPROVAL_REQUIRED` | `APPROVAL_REQUIRED` |
| Executed                    | `REPLAY`            | `REPLAY`            | `REPLAY`            |

The [PostgreSQL tests](p08/postgres.integration.mjs) replay the nine histories against
all three policies and check receipts, persisted roles, Outbox rows and execution
events. Each policy also has four controls covering principal and agent
reissue, approver reissue before approval, and the same person in another tenant.
Four additional tests per candidate cover repeated reissue and fresh approval,
legacy approvals with no saved key, in-place permission updates, and
rollback when approval recording fails.

The sequential checks assume a valid deadline, a stable target, an authorized
caller and retained receipts. The receiver experiments use separate PostgreSQL
databases for the sender and receiver with all receiver effects in the Inbox transaction.
The host opts into the new rule by applying migration 003 and calling
`bindApproval` from its trusted policy.
