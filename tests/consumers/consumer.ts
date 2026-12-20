import 'reflect-metadata';
import assert from 'node:assert/strict';
import { NestFactory } from '@nestjs/core';
import {
  Action,
  ActionError,
  ActionsModule,
  ActionsService,
  type Invocation,
  type ReadAction,
} from '@nestarc/actions';
import { bindApproval, PostgresActionStore, type ApprovalBinding } from '@nestarc/actions/postgres';
import { validateTenantId } from '@nestarc/api-keys';
import { OutboxEvent, OutboxTenantAdminService } from '@nestarc/outbox';
import { InMemoryRbacStorage, RbacModule, RbacService } from '@nestarc/rbac';

@Action({ name: 'reports.get', mode: 'read', permission: 'reports.read', parse: (input) => input })
class ReportsGet implements ReadAction {
  constructor(readonly rbac: RbacService) {}

  execute({ input }: Invocation) {
    return { reportId: input.reportId };
  }
}

class ReportRequested extends OutboxEvent {
  static readonly eventType = 'report.requested';
}

class ReportingService extends ActionsService {
  readonly engine = 'reports';
}

function checkOutbox(tenantId: string) {
  const noSql = () => assert.fail('A capability check cannot access the database');
  const admin = new OutboxTenantAdminService({
    prisma: {
      $queryRaw: noSql,
      $executeRaw: noSql,
      $queryRawUnsafe: noSql,
      $executeRawUnsafe: noSql,
    },
  }).forTenant(tenantId);

  // Never substitute retry(id) for an operation bound to an approved revision.
  assert.equal(typeof admin.retry, 'function');
  const conditional = 'retryIfUnchanged' in admin && typeof admin.retryIfUnchanged === 'function';
  assert.equal(
    conditional,
    process.argv.includes('--expect-conditional-retry'),
    'Unexpected tenant-scoped retryIfUnchanged capability',
  );
}

async function main() {
  assert.equal(typeof PostgresActionStore, 'function');
  assert.equal(typeof bindApproval, 'function');
  require.resolve('@nestarc/actions/sql/003-approval-bindings.sql');
  require.resolve('@nestarc/actions/sql/001-actions.sql');
  const app = await NestFactory.createApplicationContext(
    ActionsModule.register({
      actions: [ReportsGet],
      imports: [RbacModule.forRoot({ storage: new InMemoryRbacStorage() })],
    }),
    { logger: false, abortOnError: false },
  );
  try {
    const actions = app.get(ActionsService);
    assert.deepEqual(actions.list(), ['reports.get']);
    const reporting = new ReportingService([app.get(ReportsGet)], {});
    assert.equal(reporting.engine, 'reports');
    assert.deepEqual(reporting.list(), actions.list());
    const tenantId = validateTenantId('tenant-a');
    const subject = { type: 'user', id: 'report-reader' };
    const rbac = app.get(ReportsGet).rbac;
    const actor = { tenantId, principalId: subject.id, agentId: 'report-bot', grantId: 'grant-1' };
    const permission = 'reports.read';
    await rbac.createRole({ tenantId, key: 'reader', permissions: [permission] });
    await rbac.assignRole({ tenantId, subject, roleKey: 'reader' });
    assert.equal((await rbac.can({ tenantId, subject, permission })).allowed, true);
    assert.equal((await rbac.can({ tenantId: 'tenant-b', subject, permission })).allowed, false);
    const input = { reportId: 'report-1' };
    const binding: ApprovalBinding = { issuanceId: 'permission-1', generationId: 'target-1' };
    await assert.rejects(
      bindApproval(
        { actor, input, name: 'reports.get', permission, phase: 'read' },
        { query: async () => assert.fail('Read checks cannot record approvals') },
        binding,
      ),
      (error: unknown) => error instanceof ActionError && error.code === 'INVALID_STATE',
    );
    const denied = (error: unknown) => error instanceof ActionError && error.code === 'FORBIDDEN';
    await assert.rejects(actions.read(actor, 'reports.get', input), denied);

    const agent = { type: 'agent', id: actor.agentId };
    const delegated = new ActionsService([app.get(ReportsGet)], {
      authorize: async (check) => {
        const a = check.actor;
        if (
          a.tenantId !== tenantId ||
          a.principalId !== subject.id ||
          a.agentId !== agent.id ||
          a.grantId !== actor.grantId ||
          check.input.reportId !== input.reportId ||
          check.permission !== permission ||
          check.name !== 'reports.get' ||
          check.phase !== 'read'
        )
          return false;
        for (const current of [subject, agent]) {
          if (!(await rbac.can({ tenantId, subject: current, permission })).allowed) return false;
        }
        return { allowed: true, version: 'demo-1' };
      },
    });
    await assert.rejects(delegated.read(actor, 'reports.get', input), denied);
    await rbac.assignRole({ tenantId, subject: agent, roleKey: 'reader' });
    assert.deepEqual(await delegated.read(actor, 'reports.get', input), input);
    await assert.rejects(
      delegated.read(actor, 'reports.get', { reportId: 'outside-grant' }),
      denied,
    );
    assert.equal(new ReportRequested().getEventType(), 'report.requested');
    checkOutbox(tenantId);
  } finally {
    await app.close();
  }
}

void main();
