# @nestarc/actions

A NestJS host can let an agent propose a change, ask a person to review it and execute the approved plan once in PostgreSQL. Each step checks current permissions. A caller that loses the response can look up the committed result by action ID.

**Version 0.2.0** · [Compatibility tests](https://github.com/nestarc/actions/blob/v0.2.0/test/consumers/README.md) · [Release notes](https://github.com/nestarc/actions/blob/v0.2.0/CHANGELOG.md)

## Install

Use Node.js `^22.23.4 || ^24.22.1` and matching versions of `@nestjs/common` and `@nestjs/core` in `^11.2.8 || ^12.0.1`. The host also supplies `reflect-metadata` 0.2.2 and `rxjs` 7.8.2 or compatible versions.

```sh
npm install --strict-peer-deps --save-exact @nestarc/actions@0.2.0
```

**Upgrading from 0.1.0** preserves the existing ledger, receipts and business keys. Existing policies continue to work with migration 001 alone. To prevent a permission regrant from reviving an old approval, opt into [approval bindings](#preserve-approval-continuity) on every writer.

## Run the examples from a repository checkout

Use the Node.js version in [.nvmrc](https://github.com/nestarc/actions/blob/v0.2.0/.nvmrc) and npm 11. The core works without a model key, AI framework, MCP server, console or database.

```sh
npm ci --strict-peer-deps --ignore-scripts
npm run example
```

The [read example](https://github.com/nestarc/actions/blob/v0.2.0/examples/read.cjs) boots NestJS, checks a grant and returns `{ reportId: 'report-1', status: 'ready' }`. To try an approved write, run the PostgreSQL tests.

```sh
npm run test:postgres
```

This starts a disposable PostgreSQL 16 container using Docker. Alternatively, point `ACTIONS_TEST_DATABASE_URL` at a disposable local database with an explicit database name, no URL parameters and an administrative test account. The tests create and drop temporary schemas and restricted roles. Keep this separate from application databases.

In the [role change example](https://github.com/nestarc/actions/blob/v0.2.0/examples/role-change.cjs), two tenants share the same member ID. Only the selected tenant changes from `member` to `admin`. Twenty concurrent execution requests return the same receipt. A failed ledger event rolls back the role change, the domain event and the approval consumption.

### Review a release in a standalone worker

The [release review example](examples/release-review.cjs) uses one handler in
both a NestJS host and a Node.js worker. Run `npm run test:postgres` to try the
[handoff](tests/postgres/release-review.spec.cjs) in a disposable schema. The
host approves a specific package version and digest. Two workers without NestJS
then execute the same action ID. Both receive the same receipt and the host
can retrieve it with `get`. A changed artifact requires a new review.

The worker only records the review in PostgreSQL. It has no publish step.
The test uses fixed identities and a single test grant. A deployed host must
resolve the original delegation and check live permissions for each phase.

## Preserve approval continuity

The [role-change example](https://github.com/nestarc/actions/blob/v0.2.0/examples/role-change.cjs) uses the optional `bindApproval` helper. The host authenticates the reviewer separately. Its authorization policy checks current authority, locks the relevant rows through commit and supplies the permission issuance ID from the locked reviewer row. Give each new grant a fresh ID, including after reactivation or reassignment.

```ts
import { bindApproval, type ApprovalBinding } from '@nestarc/actions/postgres';

// Inside authorize(check, tx), after the live permission and grant checks.
if (check.phase === 'approve' || check.phase === 'execute') {
  const binding: ApprovalBinding = { issuanceId: lockedReviewer.issuanceId };
  await bindApproval(check, tx, binding);
}
```

The approval transaction records the binding. Execution requires an exact match. Missing authority should return `false` from the host policy. A missing or changed binding throws `STALE_PLAN`. Use only trusted identifiers of 1–256 UTF-16 code units with no surrounding whitespace, control characters or unpaired surrogates. Malformed identifiers raise `INVALID_IDENTITY`.

If a target ID can be reused, include its lifetime in the delegation and preview revision **from proposal time**. Supply the same locked target's `generationId` alongside `issuanceId` at approval and execution. The helper cannot detect replacement before approval on its own.

For an existing deployment, pause and drain old approval and execution workers before cutover. Back up the ledger, permission history and bindings together. Apply migration 003 and enable the policy on every writer. Never infer an earlier issuance from a current grant. Revoke unbound approvals and obtain new intent with a new business key. Preserve executed receipts. If you roll back the application, suspend writes until every worker can enforce the policy again. Keep the binding table.

See the [migration examples](https://github.com/nestarc/actions/blob/v0.2.0/verification/p08/adoption.md) and [verification results](https://github.com/nestarc/actions/blob/v0.2.0/verification/README.md).

## Use PostgreSQL for approved writes

The adapter accepts a host-supplied `pg.Pool`. Install `pg` in the host and locate the schema shipped with the package.

```sh
npm install pg
node -p "require.resolve('@nestarc/actions/sql/001-actions.sql')"
```

On a fresh installation, apply [the PostgreSQL schema](https://github.com/nestarc/actions/blob/v0.2.0/sql/001-actions.sql) once as the migration owner. Use a separate runtime role without superuser or `BYPASSRLS` privileges. Give it schema usage, the required business table privileges and the following ledger permissions. Replace `actions_app` with your role.

```sql
GRANT SELECT, INSERT ON nestarc_actions, nestarc_action_events TO actions_app;
GRANT UPDATE (state, approver_id, result, expires_at_ms) ON nestarc_actions TO actions_app;
```

For `bindApproval`, including the role-change and Prisma examples, also apply [003-approval-bindings.sql](https://github.com/nestarc/actions/blob/v0.2.0/sql/003-approval-bindings.sql) after 001. Locate it with `require.resolve('@nestarc/actions/sql/003-approval-bindings.sql')`. Grant the runtime role only these privileges on the new table.

```sql
GRANT SELECT, INSERT ON nestarc_approval_bindings TO actions_app;
```

The binding table enforces tenant isolation and allows the runtime role to insert a binding only while the action is pending. Keep the host's permission and target tables tenant-scoped as well. Restrict SQL and tenant selection to trusted server code.

Both ledger tables enforce row-level security using the transaction-local `nestarc.tenant_id`. The host must also scope its business queries to the tenant. This example assumes the application supplies `pool`, [`RoleChange` and `authorize`](https://github.com/nestarc/actions/blob/v0.2.0/examples/role-change.cjs).

```ts
import { ActionsModule } from '@nestarc/actions';
import { PostgresActionStore } from '@nestarc/actions/postgres';

const actionsModule = ActionsModule.register({
  actions: [RoleChange],
  store: new PostgresActionStore(pool),
  authorize,
  ttlMs: 300_000,
});
```

Import `actionsModule` into your Nest module and inject `ActionsService`. Keep each step behind the appropriate authentication boundary. These calls normally happen in separate requests.

```ts
// Agent-facing endpoint. The host owns the actor and stable business key.
const proposal = await actions.propose(actor, 'members.changeRole', 'ticket-1', {
  memberId: 'member-1',
  role: 'admin',
});

// Human-only endpoints. Show the summary and wait for an explicit decision.
const review = await actions.review(reviewer, proposal.actionId);
// Only after the authenticated reviewer selects Approve
await actions.decide(reviewer, review.actionId, 'approve');

// Trusted worker with the original verified delegation
const receipt = await actions.execute(actor, proposal.actionId);
const status = await actions.get(actor, receipt.actionId);
```

Never take identity, authorization or a decision from model input. Only work performed on the supplied transaction shares the ledger's commit. For external effects, persist an Outbox event in that transaction and verify delivery independently.

### Implement a handler and policy

- Register each class explicitly with `@Action({ name, permission, mode, parse })`. Use a deterministic parser that rejects unknown fields and accepts its own normalized output. Keep input, summaries and results to plain JSON objects of at most 64 KiB each. Leave room in the preview for its version and permission.
- For a read, implement `execute({ actor, input }, tx)` without side effects and call `actions.read(actor, name, input)`. Reads can run without a store if they need no SQL.
- For a write, add `preview({ actor, input }, tx)`. Return a stable resource `version` and a `summary` of the proposed change. The service repeats the preview at approval and execution. Lock the relevant rows or condition the update on the reviewed revision. Use the supplied `tx` for the mutation and check the affected row count.
- Resolve `actor` from verified tenant, principal, agent and grant IDs. Authenticate the human reviewer separately. The host's `authorize(check, tx)` must check the current grant, target and permissions for each phase, including the approver's authority when executing.
- Return `false` to deny or `{ allowed: true, version, expiresAt }` to allow. Change the policy version whenever relevant grants or permissions change. Keep it stable across phases otherwise. The optional deadline is a Unix timestamp in milliseconds. It can shorten the default five-minute proposal lifetime.

### Recover a request

The host assigns one business key per intent within a tenant and action name. Reusing it with a different actor or normalized input raises `CONFLICT`. Expiry retains the key.

| Situation                 | What the host should do                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Lost proposal response    | Repeat `propose` with the same actor, key and input.                                                                                |
| Lost execution response   | Call `get` with the original actor and action ID. An executed action returns its stored result after an `inspect` permission check. |
| `EXPIRED` or `STALE_PLAN` | Confirm the intent again, issue a new business key and obtain a fresh approval.                                                     |
| Rejected or revoked       | Stop. A rejected proposal and a revoked approval cannot be reused.                                                                  |

Use `describeActionFailure(actionId, error)` for a known action ID. An unexpected error maps to `OUTCOME_UNKNOWN` with `next: 'inspect'`. Keep raw database errors and internal review details on the server.

## Verification and examples

The NestJS provider delegates to the TypeScript engine in [src/core](src/core).
The [Nest adapter](src/nest) reads the decorators and passes each definition
and provider instance to that engine. The [PostgreSQL adapter](src/postgres)
implements the same transaction contract. The internal core has no public
package entry point. Applications still install the NestJS peers listed above.

From a source checkout, run `node --test` before installing dependencies.
It checks the P08 models and frozen data with Node.js alone. For the package
tests below, first run `npm ci --strict-peer-deps --ignore-scripts`.

| Command or example                                                                           | What it covers                                                                                                                                     |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`                                                                                   | Boot, handler registration, input validation, policy and safe error mapping                                                                        |
| `npm run test:core`                                                                          | Compile and run the core and PostgreSQL adapter outside the checkout without NestJS or decorators. Included in `npm test`.                         |
| `npm run test:postgres`                                                                      | Tenant isolation, concurrent approval and execution, revocation, rollback, process loss and schema changes                                         |
| `npm run test:consumers`                                                                     | Install one local tarball in [three locked NestJS 11 and 12 environments](https://github.com/nestarc/actions/blob/v0.2.0/test/consumers/README.md) |
| `npm run check`                                                                              | Formatting and all three suites above                                                                                                              |
| [Prisma and audit](https://github.com/nestarc/actions/blob/v0.2.0/examples/prisma/README.md) | NestJS 11, tenant context, transactional audit and Outbox with PostgreSQL                                                                          |
| [AI and MCP](https://github.com/nestarc/actions/blob/v0.2.0/examples/nest12/README.md)       | NestJS 12, fake model and in-memory MCP client with proposal and status tools only                                                                 |

[Report retry](https://github.com/nestarc/actions/blob/v0.2.0/examples/report-retry.cjs) demonstrates how a host can gate one failed delivery attempt on receiver evidence. The standard tests use a local demonstration table. The [Outbox adapter](https://github.com/nestarc/actions/blob/v0.2.0/examples/outbox-retry.cjs) uses the tenant-scoped API in Outbox 0.5.0. Enable failure tracking with its optional migration before offering retries. Published Outbox 0.4.1 and 0.4.2 lack that API, so delegated retries stay disabled on those releases. A queued or sent event still needs receiver confirmation.

The [published package tests](https://github.com/nestarc/actions/blob/v0.2.0/test/consumers/README.md#verify-published-packages) install Tenancy 0.16.7, Idempotency 1.1.0, Audit Log 0.9.1 and Outbox 0.5.0 from npm on NestJS 11 and 12. Run `npm run test:consumers -- --published`. With `ACTIONS_TEST_DATABASE_URL` configured for a disposable local database, add `--recovery` to exercise the NestJS 11 Prisma example and the Outbox and Inbox workers.

The two optional examples install their own dependencies.

[MIT license](https://github.com/nestarc/actions/blob/v0.2.0/LICENSE)
