# Packed consumer tests

Run `npm ci` and `npm run test:consumers` from the repository root. The command builds
the package, runs `npm pack --ignore-scripts` once and installs the same tarball in three
isolated directories. The fixtures use exact releases from npm. No workspace links,
sibling repositories, running databases or application credentials are required.

| NestJS common/core | Schedule | Prisma client | Outbox | Inbox | Other Nestarc packages                                                         |
| ------------------ | -------- | ------------- | ------ | ----- | ------------------------------------------------------------------------------ |
| 11.2.8             | 5.0.1    | 7.10.1        | 0.4.1  | 0.2.0 | api-keys 0.4.0, audit-log 0.9.0, rbac 0.2.2, tenancy 0.16.6, idempotency 1.0.0 |
| 11.2.8             | 5.0.1    | 7.10.1        | 0.4.2  | 0.2.0 | api-keys 0.4.0, audit-log 0.9.0, rbac 0.2.2, tenancy 0.16.6, idempotency 1.0.0 |
| 12.7.2             | 12.0.4   | 7.10.1        | 0.4.2  | —     | api-keys 0.4.0, rbac 0.2.2                                                     |

The fixtures target Node 24.23.0 and TypeScript 5.9.3 with strict checking and
`NodeNext` module resolution. This lets the CommonJS consumer load NestJS 12's ESM
entry points. Inbox 0.2.0 requires NestJS 11.2.8 or a compatible 11.x release.
Tenancy 0.16.6 and idempotency 1.0.0 declare NestJS 10/11 peers. The NestJS 11
fixture includes `@opentelemetry/api` for tenancy's public declarations.

The published audit-log 0.9.0 is covered only on NestJS 11. Its `audit-log-options.interface.d.ts`
imports `RouteInfo` from `@nestjs/common/interfaces`. In an isolated NestJS 12.7.2
install, strict NodeNext compilation fails on this import with TS2307. The NestJS 12
baseline omits that integration. Audit Log 0.9.1 resolves the type from the public NestJS middleware API. No
peer overrides or library type-check exemptions are used.

The runner adds the Actions candidate to a temporary copy of each lockfile. For
the second row it takes the exact Outbox package entry, including its integrity
hash, from the NestJS 12 lockfile. It checks the candidate against the pack result
and rejects drift elsewhere in the dependency graph. It then runs
`npm ci --strict-peer-deps --ignore-scripts`, `npm ls --all`, the fixture's TypeScript
compiler and the compiled smoke tests. With cached dependencies and a writable
npm cache, the command also works with `npm_config_offline=true`.

The tests boot Nest, discover a decorated handler with an injected RBAC service,
verify tenant-specific user access, require separate user and agent permissions and
reject access outside the grant. They exercise API key tenant validation and Outbox event
metadata, and resolve the PostgreSQL adapter and both the ledger and approval migrations from the archive.
The NestJS 11 fixture also checks audit actor context, tenant context and in-memory duplicate claims.

## Verify published packages

```sh
npm run test:consumers -- --published
# Set ACTIONS_TEST_DATABASE_URL as described in the recovery workflow below.
npm run test:consumers -- --published --recovery
```

The published mode packs only Actions locally. It installs the four dependencies
in [published.json](published.json) from the public npm registry on both NestJS
11.2.8 and 12.7.2. Tenancy 0.16.7, Idempotency 1.1.0, Audit Log 0.9.1 and
Outbox 0.5.0 run together with strict peer and NodeNext checks. Inbox 0.2.0
runs only on NestJS 11. The three older combinations above remain available
through the default command.

The runner uses a fresh npm cache for each invocation. Before installation it
checks each release's exact version, registry tarball URL and SHA-512 integrity,
and rejects unrelated lockfile changes. It also checks the conditional retry
API, tenant and actor isolation, and duplicate claims. CI adds `--recovery`
to exercise the [database workflow](#run-the-recovery-workflow) on NestJS 11.
The recovery consumer also runs the [P08-23 adoption tests](../../verification/p08/adoption.md)
on the same installed tarball before it can become a release artifact.
The pack check rejects missing migrations, missing emitted files and unexpected contents.
This mode requires network access and cannot be combined with local archive options.

## Keep the verified Actions tarball

Add `--pack-destination <dir>` to any consumer run. CI uses the following command
with a disposable database configured for the [recovery workflow](#run-the-recovery-workflow).

```sh
artifacts="$(mktemp -d)"
npm run test:consumers -- --published --recovery --pack-destination "$artifacts"
```

The runner checks the package name, version and archive filename against the root
`package.json`. Once all requested checks pass, it verifies the tarball's SHA-512
digest again, saves those same bytes and prints the path and npm integrity value.
It creates the directory if needed and fails if the output file already exists.

## Retry capability checks

The Inbox fixture checks that the tenant view exposes requeue and replay and that
the TypeScript requeue input requires `expectedVersion`. Both baseline Outbox releases
expose `retry(id)` and lack `retryIfUnchanged` on the tenant view. An operation approved
for a particular revision must stay disabled when conditional retry is unavailable.
The checks inspect the API surface without calling any retry, requeue or replay method.

To additionally check a trusted local Outbox build that implements conditional
retry, supply its tarball explicitly. The command imports code from that archive.

```sh
npm run test:consumers -- --outbox-candidate ./outbox-candidate.tgz
```

This adds a fourth isolated NestJS 11 run. Only the Outbox entry may change.
The runner checks the supplied archive's integrity and requires the tenant view to
expose `retryIfUnchanged`. Verifying the method's presence does not establish its
transactional behavior. Run `npm run test:postgres` separately for Actions transactions.

## Verify local candidates

Use four trusted companion archives from the same development run. Local builds
can differ from the published packages even when their version strings match.
The runner verifies the integrity of each selected archive in the consumer lockfile. It never falls back to a published release for a requested candidate.

From the Actions checkout, with the sibling checkouts and their build dependencies
installed, create one fresh directory for this run.

```sh
set -e
artifacts="$(mktemp -d)"
for repo in outbox nestjs-audit-log nestjs-tenancy idempotency
do
  (cd "../$repo" && npm run build && npm pack --ignore-scripts --pack-destination "$artifacts")
done
npm run test:consumers -- --candidate-dir "$artifacts"
```

This mode runs both NestJS 11.2.8 and 12.7.2 with the four local packages. It
checks the public type of the conditional Outbox transaction, the audit route
configuration, tenant and actor isolation and duplicate claims. NestJS 12 uses
strict NodeNext resolution with TypeScript 5.9.3. The published Inbox package
requires NestJS 11 and runs in the NestJS 11 fixture only.

### Run the recovery workflow

Set `ACTIONS_TEST_DATABASE_URL` to a disposable local PostgreSQL 16 database.
Use an explicit database name with no URL parameters. The account needs permission
to create schemas and a database. The test creates and removes a dedicated random
database because Inbox workers read tables in the public schema. A process killed
during a run can leave a database with the prefix `actions_recovery_` behind.

```sh
npm run test:consumers -- --published --recovery
# For local builds, use the archives created above instead.
npm run test:consumers -- --candidate-dir "$artifacts" --recovery
```

This adds a NestJS 11 fixture using the Prisma example's locked dependencies and
Inbox 0.2.0. After the audited role change it installs the optional Outbox migration
`@nestarc/outbox/src/sql/enable-failure-tokens.sql` in the new database and exercises
[the worker test](recovery.cjs). The host stores a failure token with verified rollback
evidence and a report revision. The tool receives an opaque review ID. Only a matching
failure can be requeued in the transaction that consumes its approval.

- Two approved requests race. One queues the original event. A ledger failure rolls
  back the queue change, and a new failure invalidates the old approval.
- Two PostgreSQL Idempotency clients compete for one scoped claim. Only the owner
  can complete it. A fresh client retrieves the action ID, and the ledger checks
  the current grant again, including after revocation.
- The receiver accepts the event, restarts and handles 100 duplicate deliveries.
  The report update, completion record and Inbox completion commit together.
- A lost acknowledgement after receiver commit leaves a failed sender record.
  The completion record prevents another retry. An older revision cannot overwrite
  the current report.

This example uses an in-process publisher and a single test database for sender
and receiver evidence. A deployment with separate databases needs a trusted way
to reconcile current receiver evidence. Keep retries disabled for uncertain outcomes.
