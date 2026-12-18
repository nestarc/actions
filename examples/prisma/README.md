# Verify one role change with NestJS 11, Prisma and PostgreSQL

This optional consumer exercises the local Actions build alongside the published
`@nestarc/tenancy` 0.16.7, `@nestarc/audit-log` 0.9.1 and `@nestarc/outbox` 0.5.0
packages. It uses NestJS 11.2.8 and Prisma 7.10.1. Run from the checkout root with
Node.js 24.23.0 and a dedicated local PostgreSQL 16 test database.

```sh
npm ci --strict-peer-deps
npm run build
cd examples/prisma
npm ci --strict-peer-deps
# Set ACTIONS_TEST_DATABASE_URL in your environment before running this step.
npm run smoke
```

Use a local PostgreSQL URL with an explicit database name and no query parameters.
The test account needs permission to create and drop its own schema. Each run creates
a unique `actions_prisma_<uuid>` schema and removes it in `finally`. A forced process
termination can leave that schema behind. The example never reads `DATABASE_URL`.

## What the smoke checks

1. The Nest application uses the same role preview, grant and permission checks as the
   [PostgreSQL example](../role-change.cjs). Missing, bypassed and mismatched tenant
   contexts fail before the action starts.
2. The proposal rejects caller-supplied metadata. A human approves a valid role change.
   Temporary constraints reject the audit write, domain event and final ledger event
   in separate attempts. Each time, the member keeps the old role,
   the receipt stays approved and both audit and Outbox remain empty.
3. Retrying the same action and replaying the result leaves one role change, one audit
   record and two pending Outbox events. The test retrieves the audit row by tenant
   and member ID. The member with the same ID in the second tenant
   stays unchanged.

## Transaction ownership

[The store](src/store.ts) lets `AuditService.withManualTransaction()` own each transaction.
`tenancyTransactionCallback()` and `bindActionSession()` use the same tenant setting
and Prisma transaction. Only host code and the ledger provide SQL to the adapter.
All request values travel as bound parameters. [The handler](src/smoke.ts) uses the
transaction client and its bound log writer. The server records the approved policy
version, principal, grant and reviewer in audit metadata. Those fields stay out of both
event payloads.

- The audit delivery adapter stages `nestarc.audit.recorded.v1` with the audit ID as its
  idempotency key.
- `OutboxEmitter.emit(tx, event, options)` stages `member.role.changed` with the action ID
  as its idempotency key. Its payload contains only the action ID, member ID and new role.

Both events carry the action ID for correlation. The locked action receipt prevents
another business write on replay. Consumers still need to deduplicate redeliveries.

The smoke supplies fixture identities and uses a schema owner for setup and execution.
Application authentication, restricted-role RLS checks and worker delivery are outside
this example. In an application, derive the tenant, actor and reviewer from verified
host identities and run the Outbox worker separately.
