# P08 · Can a reissued permission revive an old approval?

**Proposed host policy.** When a person approves a role change, their permission
to approve that change must remain valid until execution. Once withdrawn, that
approval can never authorize a new commit, even if the same person regains the
same permission. A fresh proposal and approval can still succeed.

For concurrent withdrawal and execution with the issuance ID policy, see
[P08-2 · PostgreSQL lock ordering](p08/concurrency.md). Run it separately with
`npm run verify:p08-2`. [P08-3 · Approval continuity in AnTT](p08/antt/README.md)
defines the rule and checks it over arbitrary finite histories with
`npm run verify:p08-3`. [P08-4 · Comparing generated paths with Actions](p08/refinement.md)
uses AnTT to generate 232 paths and replays them against PostgreSQL with
`npm run verify:p08-4`. [P08-5 · Concurrent workers](p08/workers.md) runs
2, 8 and 20 workers on one approval during withdrawal and reissue with
`npm run verify:p08-5`. [P08-6 · Worker loss and commit recovery](p08/recovery.md)
uses new worker processes to retry the original action after a crash or lost
commit acknowledgement with `npm run verify:p08-6`.
[P08-7 · Lost delivery responses](p08/delivery.md) connects Actions, Outbox
and Inbox across two PostgreSQL databases. Run `npm run verify:p08-7` to drop
HTTP responses after the receiver commits and check actual redeliveries.
[P08-8 · Inbox retention and delayed redelivery](p08/retention.md) compares
payload cleanup with removal of the whole receipt, including a message
redelivered after the sender reached `SENT`. Run `npm run verify:p08-8`.
[P08-9 · Business effects across message IDs](p08/effects.md) uses a
tenant, action and effect type to protect a receiver update when the Inbox
receipt disappears or the transport changes IDs. Run `npm run verify:p08-9`.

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
and drops schemas and roles.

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
caller and retained receipts. The AnTT proof covers the abstract issuance ID
protocol. P08-4 tests the implementation on a bounded set of paths. P08-7
checks HTTP delivery to an Inbox handler that writes through its transaction.
P08-8 checks how long that receiver remembers a completed message.
P08-9 checks a separate business key in the receiver transaction.
A general refinement proof and effects outside that transaction remain open.
The experiments leave the shipped policy, schema and runtime unchanged.
