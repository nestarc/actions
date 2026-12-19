# Changelog

## [0.2.0]

- Add opt-in `bindApproval` and the `ApprovalBinding` type to `@nestarc/actions/postgres`. A host can persist the reviewer permission issuance and optional target generation at approval and require an exact match at execution.
- Add optional migration `003-approval-bindings.sql`. Its row security permits runtime insertion only for a pending action in the current tenant. Apply it after 001 and grant the runtime role `SELECT, INSERT` on the new table.
- Update the role-change and Prisma examples to enforce issuance continuity. Existing unbound approvals need fresh intent when the policy is enabled. The v1 ledger and APIs for hosts that keep their current policies remain compatible.

Drain older writers before cutover. Keep the binding history and suspend writes if rolling back to workers that ignore it. See the [upgrade guide](https://github.com/nestarc/actions/blob/v0.2.0/README.md#preserve-approval-continuity).

## [0.1.0]

Version 0.1.0 keeps the public TypeScript API and the v1 PostgreSQL ledger from `0.1.0-alpha.0`. Existing installations can upgrade the package in place. Keep the tables and business keys intact. No SQL migration is required.

### Changes since 0.1.0-alpha.0

- Decisions and executions now check the deadline again after writing the ledger event. If the deadline has passed, the transaction rolls back with `EXPIRED`, including any business changes made on the same connection.
- If a new handler parser rejects a previously stored input during approval or execution, the service returns `STALE_PLAN`. Request a fresh proposal and approval. Invalid input on a new request still returns `INVALID_INPUT`.
- Returned summaries and results are independent copies. Updating a receipt can no longer change records held by a custom store.

### Verification

The [consumer tests](https://github.com/nestarc/actions/blob/v0.1.0/test/consumers/README.md#keep-the-verified-actions-tarball) can save the exact npm archive used for NestJS 11 and 12 compatibility checks and PostgreSQL recovery. CI also runs the core and PostgreSQL tests on Node.js 22.23.4.

## [0.1.0-alpha.0] - 2026-12-18

First alpha release. There is no earlier Actions API or ledger to upgrade. Existing applications can opt in by registering the module. The PostgreSQL schema is installed separately.

- Added explicit NestJS handlers, delegated identity checks, read policies and human review of write proposals.
- Added tenant-scoped PostgreSQL receipts, one-time approval, revocation, preview checks and recovery after a lost response.
- Added the role-change example with Prisma, tenant context, audit and Outbox on NestJS 11.
- Added optional proposal and lookup tools for NestJS 12 with a fake model and in-memory MCP transport.
- Added a conditional retry adapter and a PostgreSQL test with Outbox and Inbox workers. The example keeps the failure token on the server and requires receiver evidence.

### Verification

| Check                         | Verification steps                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core and package installation | Run `npm run check`. The [matrix](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/test/consumers/README.md) lists the exact released dependencies per fixture.                                                                                                                                                       |
| Database upgrade and rollback | [PostgreSQL tests](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/test/postgres/roles.test.cjs) read v1 records before and after adding and removing the expiry index. [Recovery tests](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/test/postgres/guards.test.cjs) verify access after disabling writes. |
| Local transaction failures    | Run the [Prisma smoke test](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/examples/prisma/README.md) to force audit, domain event and ledger failures before testing replay.                                                                                                                                       |
| NestJS 12 integrations        | Run [the transport tests](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/examples/nest12/README.md). Strict NodeNext consumers load the four published companions together. Inbox stays on NestJS 11.                                                                                                               |
| Report recovery               | [Published package tests](https://github.com/nestarc/actions/blob/v0.1.0-alpha.0/test/consumers/README.md#verify-published-packages) cover two approvals, worker restarts, duplicate delivery and a lost acknowledgement.                                                                                                   |

Run `npm run test:consumers -- --published --recovery` with a disposable PostgreSQL database. The role change and report retry tests use published companion packages, an in-process publisher and no live model.
