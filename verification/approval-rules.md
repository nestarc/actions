# P01–P07 · Approval and execution in Actions 0.2.0

All seven rules have passing PostgreSQL examples at [v0.2.0](releases/0.2.0.md).
The cases below concern one write action in the role-change example. They
use the same tenant and action ID across retries. A new write means a
committed business change. An authorized read of a receipt is a separate
operation.

## What the tests observed

| Rule                      | Operation                                                                                                                                                                                            | Expected evidence                                                                                                                                                                                          |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P01 · Approval required   | Execute a [pending proposal](../tests/postgres/roles.spec.cjs#L8-L27) or a [rejected proposal](../tests/postgres/receipts.spec.cjs#L5-L16).                                                            | Both return `APPROVAL_REQUIRED`. No role change, Outbox row or execution event.                                                                                                                            |
| P02 · Explicit revocation | [Approve, then revoke](../tests/postgres/recovery.spec.cjs#L20-L27) before executing that ID.                                                                                                         | `APPROVAL_REQUIRED`, state still `revoked`, zero role changes.                                                                                                                                             |
| P03 · Policy version      | After approval, [increment the grant version](../tests/postgres/roles.spec.cjs#L115-L130) while leaving access in place.                                                                              | `STALE_PLAN` and zero changes. A [changed handler permission](../tests/postgres/guards.spec.cjs#L41-L57) also invalidates the plan.                                                                         |
| P04 · Reviewed target     | After approval, [increment the member revision](../tests/postgres/roles.spec.cjs#L116-L130) without changing the role.                                                                                | `STALE_PLAN`. The only version increment is the test's own edit. No Outbox row or execution event. Re-propose and review the new state.                                                                    |
| P05 · Replay              | Lose the commit response and [retry in two fresh workers](p08/recovery.integration.mjs#L153-L191).                                                                                                          | Both return the stored receipt with [zero handler calls](p08/recovery-worker.mjs#L104-L112) on replay. [Withdrawing inspection rights](p08/recovery.integration.mjs#L195-L237) yields `FORBIDDEN` and zero calls. |
| P06 · Deadline            | Expire [during the handler or after the ledger write](../tests/postgres/recovery.spec.cjs#L46-L89). In the latter case the test sets the clock exactly to the deadline after the real SQL operations. | `EXPIRED` rolls back the transaction. The late decision leaves the proposal pending. The late execution leaves the action approved and no business change, Outbox row or execution event.                  |
| P07 · Successful path     | [Approve a valid proposal and execute it concurrently](../tests/postgres/roles.spec.cjs#L29-L55).                                                                                                     | All 20 calls and a fresh service instance return the same successful receipt. One role change, one Outbox row and one execution event.                                                                     |

## Where the guarantees come from

- **P01–P02.** [Decision and execution](../src/core/engine.ts#L303-L341) lock
  the action. A new write requires the approved state and an approver ID.
  P02 assumes the revocation commits first. The [P08 reference model](p08/model.mts#L3-L16)
  covers explicit revocation under original, absent and reissued reviewer
  permissions. The separate [AnTT model](p08/antt/README.md) starts with
  an approval already in place and omits explicit decision transitions.
- **P03–P04.** [Revalidation](../src/core/engine.ts#L283-L298) compares the
  policy version and the [preview digest](../src/core/engine.ts#L79-L93),
  which covers the required permission, version and summary. The host
  must expose relevant changes through these inputs and keep the checked
  state stable through commit. See the example's [target lock](../examples/role-change.cjs#L29-L41)
  and [authority checks](../examples/role-change.cjs#L67-L108). These are
  implementation checks. The P08 proofs do not establish P01–P04.
- **P05.** The [executed branch](../src/core/engine.ts#L328-L346) calls
  [inspect](../src/core/engine.ts#L210-L220) before reaching the handler.
  [`no_second_commit` and `replay_forever`](p08/antt/src/Lib.antt#L172-L184)
  cover model commits and replies with a retained receipt and inspection
  rights. The process test measures actual handler calls. A rolled-back
  attempt can run the handler again. Only work in the same transaction
  shares the receipt's commit.
- **P06.** The earlier of the stored and current policy deadlines applies.
  The service checks before and after preview, [after the handler](../src/core/engine.ts#L344-L359)
  and [after the transition](../src/core/engine.ts#L66-L77).
  [`immutable_expiry`](p08/lifecycle/src/Lib.antt#L691-L698) assumes a
  monotone clock at the final check. Neither the test nor the model
  bounds the time between that check and physical commit.
- **P07.** [`normal_commit`](p08/antt/src/Lib.antt#L197-L198) supplies
  a successful example under valid authority. This excludes a model that
  always denies writes. It makes no promise of eventual progress under
  contention or failure.

## Reproduce

From the Actions root, use the pinned Node.js version, installed dependencies
and Docker. Leave `ACTIONS_TEST_DATABASE_URL` unset for disposable PostgreSQL.

```sh
npm run test:postgres
npm run verify:p08-6
npm run verify:p08
```

The first command covers all seven rules, including the ordinary receipt
retry. The second measures P05 handler calls during crash recovery. The third
compares all nine P08 states with PostgreSQL, including P02. For
the current finite model checks, run `npm run verify:p08-3` and
`npm run verify:p08-22`. The [frozen replay](p08/frozen/README.md) explains
how these checks relate to the archived proofs. The
[release report](releases/0.2.0.md) identifies which checks ran in CI.
