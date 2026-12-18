# Changelog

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
