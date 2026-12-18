import 'reflect-metadata';
import assert from 'node:assert/strict';
import { AuditContext } from '@nestarc/audit-log';
import { MemoryStorage } from '@nestarc/idempotency';
import { InboxService } from '@nestarc/inbox';
import { TenancyContext } from '@nestarc/tenancy';

async function main() {
  await AuditContext.runAs({ id: 'report-reader', type: 'user' }, async () => {
    assert.equal(AuditContext.getActor()?.id, 'report-reader');
  });
  const tenants = new TenancyContext();
  const storage = new MemoryStorage();
  const noSql = () => assert.fail('A capability check cannot access the database');
  const inbox = new InboxService({
    prisma: { $queryRawUnsafe: noSql, $executeRawUnsafe: noSql, $transaction: noSql },
    consumers: ['reports'],
    worker: { enabled: false },
  });
  try {
    for (const tenant of ['tenant-a', 'tenant-b']) {
      await tenants.run(tenant, async () => {
        const scoped = inbox.admin.forTenant(tenant);
        type Requeue = Parameters<typeof scoped.requeue>[0];
        const needsVersion: Requeue extends { expectedVersion: string } ? true : false = true;
        assert.ok(needsVersion && typeof scoped.requeue === 'function');
        assert.equal(typeof scoped.replay, 'function');
        const key = tenants.getTenantId() + ':reports.get';
        assert.equal((await storage.create(key, undefined, 60)).acquired, true);
        assert.equal((await storage.create(key, undefined, 60)).acquired, false);
        assert.equal(tenants.getTenantId(), tenant);
      });
    }
    assert.equal(tenants.getTenantId(), null);
  } finally {
    await storage.onModuleDestroy();
    await inbox.close();
  }
}

void main();
