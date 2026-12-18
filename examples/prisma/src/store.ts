import type { ActionSession, ActionStore, ActionTransaction } from '@nestarc/actions';
import { ActionError } from '@nestarc/actions';
import { bindActionSession } from '@nestarc/actions/postgres';
import type { AuditService, ManualAuditTransactionScope } from '@nestarc/audit-log';
import type { OutboxEmitter, OutboxEvent, OutboxEmitOptions } from '@nestarc/outbox';
import { TenancyService, tenancyTransactionCallback } from '@nestarc/tenancy';
import type { Prisma, PrismaClient } from './generated/prisma/client';

// The ledger and the handler share this exact transaction and its bound audit writer.
export class PrismaActionTransaction implements ActionTransaction {
  constructor(
    readonly db: Prisma.TransactionClient,
    readonly log: ManualAuditTransactionScope<Prisma.TransactionClient>['log'],
    private readonly outbox: OutboxEmitter,
  ) {}

  emit(event: OutboxEvent, options: OutboxEmitOptions) {
    return this.outbox.emit(this.db, event, options);
  }

  async query<Row extends Record<string, unknown>>(sql: string, values: unknown[] = []) {
    // The adapter accepts SQL only from the installed ledger and host policy.
    // Values stay separate from the SQL, including every tenant and member ID.
    const rows = await this.db.$queryRawUnsafe<Row[]>(sql, ...values);
    return { rows };
  }
}

export class PrismaActionStore implements ActionStore {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly tenancy: TenancyService,
    private readonly outbox: OutboxEmitter,
  ) {}

  async transaction<T>(
    tenantId: string,
    readOnly: boolean,
    work: (session: ActionSession) => Promise<T>,
  ): Promise<T> {
    if (this.tenancy.isTenantBypassed() || this.tenancy.getCurrentTenant() !== tenantId) {
      throw new ActionError('FORBIDDEN');
    }
    return this.audit.withManualTransaction(this.prisma, async ({ tx, log }) => {
      if (readOnly) await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      const run = tenancyTransactionCallback(
        this.tenancy,
        async (db: Prisma.TransactionClient) => {
          const transaction = new PrismaActionTransaction(db, log, this.outbox);
          return work(await bindActionSession(transaction, tenantId));
        },
        { dbSettingKey: 'nestarc.tenant_id' },
      );
      return run(tx);
    });
  }
}
