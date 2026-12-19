import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { NestFactory } from '@nestjs/core';
import type { INestApplicationContext } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  Action,
  ActionError,
  ActionsModule,
  ActionsService,
  type ActionPolicy,
  type ActionTransaction,
  type Execution,
  type WriteAction,
} from '@nestarc/actions';
import {
  AuditContext,
  AuditService,
  applyAuditTableSchema,
  createOutboxAuditDelivery,
  defineAuditConfig,
} from '@nestarc/audit-log';
import { OutboxEmitter, OutboxEvent } from '@nestarc/outbox';
import { TenancyContext, TenancyService } from '@nestarc/tenancy';
import { Prisma, PrismaClient } from './generated/prisma/client';
import { PrismaActionStore, PrismaActionTransaction } from './store';

// Reuse the two-tenant fixtures, locked preview and independent permission checks.
const { RoleChange, authorize, setup } = require('../../role-change.cjs') as {
  RoleChange: new () => WriteAction;
  authorize: ActionPolicy;
  setup(pool: Pool): Promise<void>;
};
const name = 'members.changeRole';

class MemberRoleChanged extends OutboxEvent {
  static readonly eventType = 'member.role.changed';
  constructor(
    readonly actionId: string,
    readonly memberId: string,
    readonly role: string,
  ) {
    super();
  }
}

class AuditedRoleChange extends RoleChange {
  override async execute(
    { actor, actionId, approverId, policyVersion, input }: Execution,
    tx: ActionTransaction,
  ) {
    if (!(tx instanceof PrismaActionTransaction)) throw new ActionError('INVALID_CONFIGURATION');
    const { memberId, role } = input;
    if (typeof memberId !== 'string' || typeof role !== 'string')
      throw new ActionError('INVALID_INPUT');
    const updated = await tx.db.member.updateMany({
      where: { tenantId: actor.tenantId, memberId, role: { not: role } },
      data: { role, version: { increment: 1 } },
    });
    if (updated.count !== 1) throw new ActionError('STALE_PLAN');
    // delivery stages the audit summary in outbox_events on the same connection.
    await AuditContext.runAs({ type: 'system', id: actor.agentId }, () =>
      tx.log({
        action: 'member.role.changed',
        targetType: 'Member',
        targetId: memberId,
        metadata: {
          correlationId: actionId,
          principalId: actor.principalId,
          grantId: actor.grantId,
          approverId,
          policyVersion,
        },
      }),
    );
    // Only the member change and its stable operation ID belong in the domain event.
    await tx.emit(new MemberRoleChanged(actionId, memberId, role), {
      tenantId: actor.tenantId,
      aggregateType: 'Member',
      aggregateId: memberId,
      idempotencyKey: actionId,
      correlationId: actionId,
    });
    return { memberId, role };
  }
}
Action({
  name,
  permission: name,
  mode: 'write',
  parse({ memberId, role, ...extra }) {
    if (
      Object.keys(extra).length ||
      typeof memberId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(memberId) ||
      (role !== 'member' && role !== 'admin')
    ) {
      throw new ActionError('INVALID_INPUT');
    }
    return { memberId, role };
  },
})(AuditedRoleChange);

async function main() {
  const connectionString = process.env.ACTIONS_TEST_DATABASE_URL;
  const url = connectionString && URL.canParse(connectionString) ? new URL(connectionString) : null;
  if (
    !url ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.search ||
    url.pathname.length < 2
  ) {
    throw new Error('Set ACTIONS_TEST_DATABASE_URL to an isolated local PostgreSQL test database.');
  }
  const schema = 'actions_prisma_' + randomUUID().replaceAll('-', '');
  const connection = { connectionString, options: '-c search_path=' + schema };
  const pool = new Pool(connection);
  const prisma = new PrismaClient({ adapter: new PrismaPg(connection, { schema }) });
  const tenant = new TenancyContext();
  let app: INestApplicationContext | undefined;
  let created = false;
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    assert.equal((await pool.query('SELECT current_schema() AS name')).rows[0].name, schema);
    const [current] = await prisma.$queryRaw<
      { name: string }[]
    >`SELECT current_schema()::text AS name`;
    assert.equal(current.name, schema);
    for (const path of [
      '@nestarc/actions/sql/001-actions.sql',
      '@nestarc/actions/sql/003-approval-bindings.sql',
      '@nestarc/outbox/src/sql/create-outbox-table.sql',
    ]) {
      await pool.query(readFileSync(require.resolve(path), 'utf8'));
    }
    await setup(pool);
    const outbox = new OutboxEmitter({ prisma });
    const config = defineAuditConfig({
      shared: {
        provider: 'postgresql',
        tableName: schema + '.audit_logs',
        prismaModule: { Prisma },
        actorRequired: true,
        tenantRequired: true,
        tenantResolver: () => tenant.getTenantId(),
        delivery: createOutboxAuditDelivery(outbox),
      },
      module: {
        actorExtractor: () => ({ id: null, type: 'system' }),
        strictManualValidation: true,
      },
    });
    await applyAuditTableSchema(prisma, config.schemaOptions);
    const audit = new AuditService({ ...config.moduleOptions, prisma });
    const store = new PrismaActionStore(prisma, audit, new TenancyService(tenant), outbox);
    app = await NestFactory.createApplicationContext(
      ActionsModule.register({ actions: [AuditedRoleChange], authorize, store }),
      { logger: false, abortOnError: false },
    );
    const actions = app.get(ActionsService);
    const actor = {
      tenantId: 'tenant-a',
      principalId: 'user-1',
      agentId: 'agent-1',
      grantId: 'grant-1',
    };
    const reviewer = { tenantId: actor.tenantId, approverId: 'reviewer-1' };
    const input = { memberId: 'member-1', role: 'admin' };
    const propose = () => actions.propose(actor, name, 'ticket-1', input);
    await assert.rejects(propose(), { code: 'FORBIDDEN' });
    await assert.rejects(tenant.runWithoutTenant(propose), { code: 'FORBIDDEN' });
    await assert.rejects(tenant.run('tenant-b', propose), { code: 'FORBIDDEN' });

    // This fixed identity represents an already authenticated and authorized tenant.
    await tenant.run(actor.tenantId, async () => {
      await assert.rejects(
        actions.propose(actor, name, 'ticket-1', {
          ...input,
          metadata: { policyVersion: 'forged' },
        }),
        { code: 'INVALID_INPUT' },
      );
      const { actionId } = await propose();
      assert.equal((await actions.review(reviewer, actionId)).state, 'pending');
      await actions.decide(reviewer, actionId, 'approve');
      const policyVersion = await store.transaction(
        actor.tenantId,
        true,
        async (session) => (await session.find(actionId, false))?.policyVersion,
      );
      assert.ok(policyVersion);

      // Reject each write in turn. All earlier changes must roll back with it.
      for (const [table, constraint, predicate] of [
        ['audit_logs', 'stop_audit', "action <> 'member.role.changed'"],
        ['outbox_events', 'stop_domain', "event_type <> 'member.role.changed'"],
        ['nestarc_action_events', 'stop_execution', "state <> 'executed'"],
      ]) {
        await pool.query(`ALTER TABLE ${table} ADD CONSTRAINT ${constraint} CHECK (${predicate})`);
        await assert.rejects(actions.execute(actor, actionId), new RegExp(constraint));
        assert.equal((await actions.get(actor, actionId)).state, 'approved');
        assert.equal(await prisma.member.count({ where: { role: 'admin' } }), 0);
        assert.equal((await pool.query('SELECT 1 FROM audit_logs')).rowCount, 0);
        assert.equal((await pool.query('SELECT 1 FROM outbox_events')).rowCount, 0);
        await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT ${constraint}`);
      }
      const receipt = await actions.execute(actor, actionId);
      assert.equal(receipt.state, 'executed');
      assert.deepEqual(receipt.result, input);
      assert.deepEqual(await actions.execute(actor, actionId), receipt);
      assert.deepEqual(await prisma.member.findMany({ orderBy: { tenantId: 'asc' } }), [
        { tenantId: 'tenant-a', ...input, version: 2 },
        { tenantId: 'tenant-b', ...input, role: 'member', version: 1 },
      ]);
      const [auditRows, events] = await Promise.all([
        pool.query('SELECT * FROM audit_logs'),
        pool.query('SELECT * FROM outbox_events'),
      ]);
      const history = await audit.query({
        tenantId: actor.tenantId,
        targetId: input.memberId,
        targetType: 'Member',
      });
      assert.deepEqual(
        history.entries.map((entry) => entry.id),
        [auditRows.rows[0].id],
      );
      assert.equal(auditRows.rowCount, 1);
      assert.equal(events.rowCount, 2);
      const row = auditRows.rows[0];
      const event = events.rows.find((item) => item.event_type === 'nestarc.audit.recorded.v1');
      const change = events.rows.find((item) => item.event_type === MemberRoleChanged.eventType);
      assert.ok(event && change);
      assert.equal(row.tenant_id, actor.tenantId);
      assert.equal(row.actor_id, actor.agentId);
      assert.deepEqual(row.metadata, {
        principalId: actor.principalId,
        grantId: actor.grantId,
        approverId: reviewer.approverId,
        policyVersion,
        correlationId: actionId,
      });
      assert.equal(event.status, 'PENDING');
      assert.equal(event.event_type, 'nestarc.audit.recorded.v1');
      assert.equal(event.tenant_id, actor.tenantId);
      assert.equal(event.payload.auditId, row.id);
      assert.equal(event.payload.correlationId, actionId);
      assert.equal('metadata' in event.payload, false);
      assert.equal('policyVersion' in event.payload, false);
      assert.equal(event.idempotency_key, row.id);
      assert.equal(change.status, 'PENDING');
      assert.equal(change.tenant_id, actor.tenantId);
      assert.equal(change.idempotency_key, actionId);
      assert.equal(change.correlation_id, actionId);
      assert.deepEqual(change.payload, { actionId, ...input });
    });
    assert.equal(tenant.getTenantId(), null);
  } finally {
    try {
      await Promise.all([app?.close(), prisma.$disconnect()]);
    } finally {
      try {
        if (created) await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await pool.end();
      }
    }
  }
  console.log(
    'Passed: tenant checks, three rollbacks, one role change, one audit row, two pending Outbox events and replay.',
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
