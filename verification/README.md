# P08 · Can a reissued permission revive an old approval?

**Proposed host policy.** When a person approves a role change, their permission
to approve that change must remain valid until execution. Once withdrawn, that
approval can never authorize a new commit, even if the same person regains the
same permission. A fresh proposal and approval can still succeed.

## Progress and remaining goals

The issuance ID candidate and the receiver policies are research fixtures.
The shipped example still permits an old approval after reissue. Its
[comparison](#finding) records one known TODO.

| Stage                            | What the experiment established                                                                       | Reproduce               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------- |
| [P08](#finding)                  | A new issuance ID distinguishes a regrant from continued authority.                                   | `npm run verify:p08`    |
| [P08-2](p08/concurrency.md)      | Permission row locks order execution and withdrawal in PostgreSQL.                                    | `npm run verify:p08-2`  |
| [P08-3](p08/antt/README.md)      | AnTT checks approval continuity in the abstract model over arbitrary finite histories.                | `npm run verify:p08-3`  |
| [P08-4](p08/refinement.md)       | Actions and PostgreSQL matched 232 generated paths and 1,333 observations.                            | `npm run verify:p08-4`  |
| [P08-5](p08/workers.md)          | Up to 20 workers on one approval committed at most one role change.                                   | `npm run verify:p08-5`  |
| [P08-6](p08/recovery.md)         | Retrying one action ID recovered after worker loss or a lost commit response.                         | `npm run verify:p08-6`  |
| [P08-7](p08/delivery.md)         | Inbox recognized completed messages after a lost HTTP response.                                       | `npm run verify:p08-7`  |
| [P08-8](p08/retention.md)        | Payload cleanup preserved deduplication. Receipt deletion allowed a second write.                     | `npm run verify:p08-8`  |
| [P08-9](p08/effects.md)          | A retained business key covered new message IDs and deleted Inbox receipts.                           | `npm run verify:p08-9`  |
| [P08-10](p08/effect-receipts.md) | A separate key and fingerprint distinguished retries from conflicting content after receiver cleanup. | `npm run verify:p08-10` |
| [P08-11](p08/restore.md)         | Checking restored data against a trusted recovery point blocked both duplicates and omissions.        | `npm run verify:p08-11` |
| [P08-12](p08/catchup.md)         | An independent journal recovered 100 post-backup effects and preserved 21 deletions across retries.   | `npm run verify:p08-12` |
| [P08-13](p08/durability.md)      | A second PostgreSQL server recovered every effect acknowledged after its archive commit.              | `npm run verify:p08-13` |
| [P08-14](p08/visibility.md)      | With eight concurrent workers, every row served from the confirmed view survived source loss.         | `npm run verify:p08-14` |
| [P08-15](p08/revision.md)        | Member versions and deletion markers preserved the last confirmed view across recovery and replay.    | `npm run verify:p08-15` |
| [P08-16](p08/generation.md)      | Generation-bound grants and messages isolated four lifetimes of a reused member ID across restore.    | `npm run verify:p08-16` |

P08 through P08-6 cover authorization, execution and retries. P08-7 through
P08-12 follow delivery, retention and recovery. P08-13 through P08-16 test
durable acknowledgements, public reads, revisions and key reuse. The AnTT
proof covers the abstract approval protocol. The implementation tests
exercise selected schedules.

Remaining research and adoption questions include the following.

- Can a failover reject an archive that predates the last confirmed generation
  and prevent a former writer from publishing after the switch?
- Can a restarted producer recover its own grant and approval history, and
  can the receiver repair gaps automatically without reopening a retired key?
- How should a host migrate approvals and messages without issuance or
  generation IDs? The shipped example still has the TODO above.
- A general proof of implementation correspondence and guarantees for
  nontransactional external effects remain open.

## Finding

In the [role-change example](../examples/role-change.cjs) at `v0.1.0`, approve a
promotion from `member` to `admin`. Delete the approver's `members.approveRole`
permission, then grant it again in a separate transaction. Keep the tenant,
approver ID, action ID and permission name unchanged. Execute the original action.

| Policy                 | Result       | Stored state | Role changes | Outbox rows | Execution events |
| ---------------------- | ------------ | ------------ | -----------: | ----------: | ---------------: |
| Example                | `COMMIT`     | `executed`   |            1 |           1 |                1 |
| Permission revision    | `STALE_PLAN` | `approved`   |            0 |           0 |                0 |
| Permission issuance ID | `STALE_PLAN` | `approved`   |            0 |           0 |                0 |

The example checks whether the approver currently has permission. Its policy
version covers the delegation, principal and agent. The [service](../src/service.ts)
records that version at proposal time, before the approver is known. Extending
the version only at approval would invalidate otherwise valid proposals.

Both [experimental policies](p08/candidate.mjs) record the approver ID and a
permission key per tenant and action during approval. They use the approval
transaction and the example's permission locks. At execution, an absent
permission yields `FORBIDDEN`. A missing or mismatched binding yields
`STALE_PLAN`. The host must request fresh intent and a new business key.
All schema changes live only in disposable test schemas.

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

Use the Node.js version in [`.nvmrc`](../.nvmrc) and install dependencies with
`npm ci --strict-peer-deps --ignore-scripts` from the repository root.

```sh
node --test verification/p08/model.test.mjs
npm run verify:p08
P08_STRICT=1 npm run verify:p08
```

The first command runs the model alone. The other commands build Actions,
run the model and start the PostgreSQL comparison. The [runner](../scripts/test-postgres.mjs)
uses a disposable PostgreSQL 16 Docker container by default. If you set
`ACTIONS_TEST_DATABASE_URL`, use a disposable local database with a database
name, no URL parameters and an administrative test account. The fixture creates
and drops schemas and roles. P08-11 through P08-16 always start their own
containers. P08-13 through P08-16 use a second PostgreSQL server for the
archive and restart it after removing the source.

On `v0.1.0` with Node.js 24.23.0 and PostgreSQL 16, both model tests and
46 of 47 database tests passed. The default run marks the one observed
example mismatch above as TODO. Strict mode reports it as a failure and exits
with code 1. Both modes fail on any candidate mismatch. A conforming example
clears the TODO automatically.

## What the comparison covers

The [TypeScript model](p08/model.mts) starts after approval and finds one shortest
history for each reachable combination. Each cell gives the expected outcome of
the next `execute` call. `COMMIT` and `REPLAY` are experiment labels.

| Action state                | Original permission | Withdrawn           | Reissued            |
| --------------------------- | ------------------- | ------------------- | ------------------- |
| Approved                    | `COMMIT`            | `FORBIDDEN`         | `STALE_PLAN`        |
| Approval explicitly revoked | `APPROVAL_REQUIRED` | `APPROVAL_REQUIRED` | `APPROVAL_REQUIRED` |
| Executed                    | `REPLAY`            | `REPLAY`            | `REPLAY`            |

The [PostgreSQL tests](p08/postgres.test.mjs) replay the nine histories against
all three policies and check receipts, persisted roles, Outbox rows and execution
events. Each policy also has four controls covering principal and agent
reissue, approver reissue before approval, and the same person in another tenant.
Four additional tests per candidate cover repeated reissue and fresh approval,
legacy approvals with no saved key, in-place permission updates, and
rollback when approval recording fails.

The sequential checks assume a valid deadline, a stable target, an authorized
caller and retained receipts. The receiver experiments use separate PostgreSQL
databases for the sender and receiver with all receiver effects in the Inbox transaction.
The experiments leave the shipped policy, schema and runtime unchanged.
