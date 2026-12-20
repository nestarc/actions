# P08-23 · Rolling out approval bindings

**A recorded approval is usable only under the same live permission
issuance.** The [PostgreSQL helper](../../src/postgres/index.ts) and
[migration 003](../../sql/003-approval-bindings.sql) are optional additions
in the Actions 0.2.0 candidate. Existing policies that never invoke the helper
keep the v1 behavior.

## Host contract

The host authenticates the reviewer before calling Actions. The
[example](../../examples/role-change.cjs) checks current permissions and locks the relevant rows
`FOR SHARE` in the service's transaction. Its `authorize` function calls
`bindApproval` in the approve and execute phases. The exported helper
`checkAuthority` alone omits the continuity check. The research tests use
that lower-level function to reproduce the old behavior.

```ts
import { bindApproval } from '@nestarc/actions/postgres';

// Inside the trusted host policy after checking the locked rows.
if (check.phase === 'approve' || check.phase === 'execute') {
  await bindApproval(check, tx, { issuanceId, generationId });
}
```

Use stable, nonempty strings from trusted rows. Do not take identifiers from
the request payload. Bind one issuance to the entire relevant reviewer
authority. In the example, insertion or a change of tenant, subject, subject
type or permission rotates the UUID. An unrelated update preserves it. A
host using flags, temporary suspension or indirect roles must also rotate
the ID on every loss and reacquisition of effective authority.

The optional generation is compared exactly, including the distinction
between a value and absence. For reusable target IDs, bind the delegation
and the preview revision to the generation **from proposal time** and lock
the matching target during approval and execution. The helper starts at
approval. It cannot detect a replacement between proposal and approval
without the earlier host checks.

## Cutover

1. Pause approving and executing workers. Drain in-flight transactions.
   An old worker can still bypass the binding check after schema expansion.
2. Back up the ledger, permission history, host grants and any existing
   bindings together. Add a fresh issuance key for each live permission.
   The example's `installApprovalKeys` migrates its existing permissions
   without updating their policy revisions.
3. As the migration owner, apply `@nestarc/actions/sql/003-approval-bindings.sql`
   after `001-actions.sql`. Grant the restricted runtime role
   `SELECT, INSERT` on `nestarc_approval_bindings`. The table has forced
   tenant row security and one binding per tenant and action. The insert
   policy locks the matching ledger row and requires it to be pending.
   Do not grant
   the runtime role permission to replace or remove a binding.
4. Enable the new policy on every writer before resuming. Never infer an
   old approval's issuance from current authority. Keep retained bindings
   with their action records. If a deployment must roll back, pause writes
   and preserve the table until every worker again enforces the rule.

| Existing record                                        | Decision                                                                                                                                     |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Approved without a binding                             | Return `STALE_PLAN` when current authority exists. Revoke the old approval and obtain a fresh proposal, business key and approval.           |
| Pending with a valid stable target                     | Review again using the current permission, then store the binding atomically with approval. If the target lifetime is uncertain, start over. |
| Revoked or expired                                     | Preserve the terminal decision or deadline. A restart never extends authority.                                                               |
| Executed                                               | Recheck inspection rights and return the existing result without a new effect or backfill.                                                   |
| Old message with absent or partial generation or grant | Keep the rejected body for reconciliation. Never fill the missing fields from today's target. Require fresh intent for new work.             |

## Evidence

Run `npm run verify:p08-23` from the repository root. The [consumer test](packed.integration.mjs)
packs the current build, checks the archive excludes verification files,
and replaces the Prisma example's workspace link with this archive and
its SHA-512 integrity value in a temporary copy of the lockfile. It verifies
module resolution in the isolated install. A disposable PostgreSQL 16
server runs the [migration and concurrency tests](adoption.integration.mjs).

- A legacy approval failed closed. The runtime role could not insert a
  binding after approval, even within the right tenant. An approved and subsequently revoked
  action stayed blocked. A pending action gained a binding at review.
  A previously executed receipt replayed without any backfill.
- An injected approval event failure rolled back the new binding. Another
  tenant could neither observe nor insert it. Runtime mutation was denied.
- A waiting worker observed withdrawal. Retrying under the new issuance
  returned `STALE_PLAN`. Twelve calls with fresh intent shared one effect.
  A separate in-place permission change and restoration also failed closed.
- Changing or dropping the generation at the same member revision failed.
  A [receiver migration control](legacy-messages.mjs) rejected nine unbound
  deliveries and quarantined seven distinct bodies. One fresh decision
  applied once. This control explicitly constructs the receiver bodies.
- The [Prisma exercise](../../examples/prisma/src/smoke.ts) rolled back
  three injected failures and committed one role change, one audit record
  and two Outbox events. A replay added no further writes.

The [P08-4 comparison](refinement.md) also runs the example policy and the
research candidate separately against the same generated paths. The
application-level failover, recovery and provider fixtures remain research
code outside the package. This rollout covers the Actions repository only.
