# @nestarc/actions

A NestJS host can let an agent propose a change, ask a person to review it and execute the approved plan once in PostgreSQL. Each step checks current permissions. A caller that loses the response can look up the committed result by action ID.

**Alpha release** · `0.1.0-alpha.0` · [Compatibility tests](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/test/consumers/README.md) · [Release notes](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/CHANGELOG.md)

## Install

Use a NestJS 11 or 12 application with `reflect-metadata` and `rxjs`. The alpha API may change before a stable release.

```sh
npm install --strict-peer-deps --save-exact @nestarc/actions@0.1.0-alpha.0
```

## Run the examples from a repository checkout

Use the Node.js version in [.nvmrc](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/.nvmrc) and npm 11. The core works without a model key, AI framework, MCP server, console or database.

```sh
npm ci --strict-peer-deps --ignore-scripts
npm run example
```

The [read example](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/examples/read.cjs) boots NestJS, checks a grant and returns `{ reportId: 'report-1', status: 'ready' }`. To try an approved write, run the PostgreSQL tests.

```sh
npm run test:postgres
```

This starts a disposable PostgreSQL 16 container using Docker. Alternatively, point `ACTIONS_TEST_DATABASE_URL` at a disposable local database with an explicit database name, no URL parameters and an administrative test account. The tests create and drop temporary schemas and restricted roles. Keep this separate from application databases.

In the [role change example](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/examples/role-change.cjs), two tenants share the same member ID. Only the selected tenant changes from `member` to `admin`. Twenty concurrent execution requests return the same receipt. A failed ledger event rolls back the role change, the domain event and the approval consumption.

## Use PostgreSQL for approved writes

The adapter accepts a host-supplied `pg.Pool`. Install `pg` in the host and locate the schema shipped with the package.

```sh
npm install pg
node -p "require.resolve('@nestarc/actions/sql/001-actions.sql')"
```

Apply [the PostgreSQL schema](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/sql/001-actions.sql) once as the migration owner, then register your handler and policy with the host. This example assumes the application supplies `pool`, `RoleChange` and `authorize`.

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

## Verification and examples

| Command or example                                                                                   | What it covers                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`                                                                                           | Boot, handler registration, input validation, policy and safe error mapping                                                                                |
| `npm run test:postgres`                                                                              | Tenant isolation, concurrent approval and execution, revocation, rollback, process loss and schema changes                                                 |
| `npm run test:consumers`                                                                             | Install one local tarball in [three locked NestJS 11 and 12 environments](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/test/consumers/README.md) |
| `npm run check`                                                                                      | Formatting and all three suites above                                                                                                                      |
| [Prisma and audit](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/examples/prisma/README.md) | NestJS 11, tenant context, transactional audit and Outbox with PostgreSQL                                                                                  |
| [AI and MCP](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/examples/nest12/README.md)       | NestJS 12, fake model and in-memory MCP client with proposal and status tools only                                                                         |

[Report retry](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/examples/report-retry.cjs) demonstrates how a host can gate one failed delivery attempt on receiver evidence. The standard tests use a local demonstration table. The [Outbox adapter](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/examples/outbox-retry.cjs) uses the tenant-scoped API in Outbox 0.5.0. Enable failure tracking with its optional migration before offering retries. Published Outbox 0.4.1 and 0.4.2 lack that API, so delegated retries stay disabled on those releases. A queued or sent event still needs receiver confirmation.

The [published package tests](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/test/consumers/README.md#verify-published-packages) install Tenancy 0.16.7, Idempotency 1.1.0, Audit Log 0.9.1 and Outbox 0.5.0 from npm on NestJS 11 and 12. Run `npm run test:consumers -- --published`. With `ACTIONS_TEST_DATABASE_URL` configured for a disposable local database, add `--recovery` to exercise the NestJS 11 Prisma example and the Outbox and Inbox workers.

The two optional examples install their own dependencies.

[MIT license](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/LICENSE)
