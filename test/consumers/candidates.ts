import 'reflect-metadata';
import assert from 'node:assert/strict';
import { RequestMethod } from '@nestjs/common';
import type { ActionTransaction } from '@nestarc/actions';
import { AuditContext, type AuditLogModuleOptions } from '@nestarc/audit-log';
import { MemoryStorage } from '@nestarc/idempotency';
import { TenancyContext } from '@nestarc/tenancy';
import { OutboxTenantAdminService } from '@nestarc/outbox';

const routes: AuditLogModuleOptions['excludeRoutes'] = [
  { path: 'health', method: RequestMethod.GET },
];
assert.equal(routes.length, 1);

// Compile the caller-owned transaction contract without issuing any database commands.
export async function retry(
  admin: OutboxTenantAdminService,
  tx: ActionTransaction,
  tenant: string,
  id: string,
) {
  const scope = admin.forTenant(tenant);
  const failed = await scope.getFailure(tx, id);
  if (failed) return scope.retryIfUnchanged(tx, id, failed.failureToken);
}

async function test() {
  const tenants = new TenancyContext();
  const cache = new MemoryStorage();
  try {
    await Promise.all(
      ['one', 'two'].map((tenant) =>
        tenants.run(tenant, () =>
          AuditContext.runAs({ type: 'system', id: tenant + '-agent' }, async () => {
            const key = tenant + ':agent:ticket';
            assert.equal((await cache.create(key, undefined, 30)).acquired, true);
            assert.equal((await cache.create(key, undefined, 30)).acquired, false);
            assert.equal(tenants.getTenantId(), tenant);
            assert.equal(AuditContext.getActor()?.id, tenant + '-agent');
          }),
        ),
      ),
    );
    assert.equal(tenants.getTenantId(), null);
    assert.equal(AuditContext.getActor()?.id, undefined);
  } finally {
    await cache.onModuleDestroy();
  }
}
void test();
