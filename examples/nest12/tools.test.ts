import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AiModule, AiService } from '@nestjs/ai';
import { FakeModel, callTool } from '@nestjs/ai/testing';
import { McpModule, type McpTokenVerifier } from '@nestjs/mcp';
import { connectMcpClient } from '@nestjs/mcp/testing';
import {
  Action,
  ActionsModule,
  type ActionRecord,
  type ActionStore,
  type Actor,
  type WriteAction,
} from '@nestarc/actions';
import { HostSessions, proposal, ReportTools } from './tools.js';

const actor: Actor = {
  tenantId: 'north',
  principalId: 'sam',
  agentId: 'support',
  grantId: 'grant-a',
};
const sessions = new Map([
  ['verified-session', actor],
  ['other-session', { ...actor, principalId: 'lee', grantId: 'grant-b' }],
]);
const scopes = ['reports:propose', 'reports:inspect'];
const caller = { user: 'verified-session', scopes };
const resource = 'https://reports.example/mcp';
const input = { failureId: '39311552-cc48-4502-afce-36e10a579867' };

// Fixtures for a local transport test. No listener, real bearer tokens or external services.
const verifier: McpTokenVerifier = {
  verifyAccessToken(token) {
    if (token !== 'fixture-token' && token !== 'wrong-client') return null;
    return {
      token,
      clientId: token === 'fixture-token' ? actor.agentId : 'different-agent',
      scopes,
      resource: new URL(resource),
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      extra: { sessionRef: caller.user },
    };
  },
};

// This single-proposal fake deliberately cannot execute a write or change its state.
let pending: ActionRecord | undefined;
const store: ActionStore = {
  async transaction(tenant, readOnly, work) {
    const current = pending?.actor.tenantId === tenant ? pending : undefined;
    return work({
      tx: {
        async query() {
          throw new Error('Unexpected SQL');
        },
      },
      now: async () => Date.now(),
      find: async (id) => (current?.actionId === id ? current : undefined),
      findByKey: async (name, key) =>
        current?.name === name && current.businessKey === key ? current : undefined,
      async insert(record) {
        assert.equal(readOnly, false);
        assert.equal(pending, undefined);
        pending = record;
        return record;
      },
      async transition() {
        throw new Error('Unexpected transition');
      },
    });
  },
};

@Action({
  name: 'report.retry',
  mode: 'write',
  permission: 'reports:retry',
  parse: (x) => proposal.parse(x),
})
class ReportRetry implements WriteAction {
  preview() {
    return { version: 'rev-1', summary: { internal: 'for human review only' } };
  }
  execute(): never {
    throw new Error('This example only proposes a retry');
  }
}

@Module({
  imports: [
    ActionsModule.register({
      actions: [ReportRetry],
      store,
      authorize: (check) =>
        check.actor.tenantId === actor.tenantId &&
        check.actor.principalId === actor.principalId &&
        check.actor.agentId === actor.agentId &&
        check.actor.grantId === actor.grantId &&
        check.permission === 'reports:retry' &&
        check.input.failureId === input.failureId &&
        (check.phase === 'propose' || check.phase === 'inspect')
          ? { allowed: true, version: 'v1' }
          : false,
    }),
  ],
  providers: [
    ReportTools,
    { provide: HostSessions, useValue: { resolve: (ref: string) => sessions.get(ref) } },
  ],
})
class ReportsModule {}

test('AI and MCP share one pending proposal and expose only its public receipt', async () => {
  const model = new FakeModel([
    { toolCalls: [{ name: 'propose_report_retry', input }] },
    'Pending review.',
  ]);
  const app = await Test.createTestingModule({
    imports: [
      ReportsModule,
      AiModule.forRoot({ models: { default: model }, include: [ReportsModule] }),
      McpModule.forRoot({
        name: 'report-demo',
        version: '1.0.0',
        include: [ReportsModule],
        auth: { verifier, resource, authorizationServers: ['https://issuer.example'] },
      }),
    ],
  }).compile();

  try {
    await app.init();
    const tools = ['get_action', 'propose_report_retry'];
    await app
      .get(AiService)
      .generateText({ prompt: 'Request a retry.', caller, tools: [ReportTools] });
    assert.deepEqual(model.lastCall?.tools.slice().sort(), tools);
    assert.ok(pending);
    assert.deepEqual(pending.actor, actor);
    const { actionId, expiresAt } = pending;
    const expected = { actionId, expiresAt, state: 'pending' };
    assert.deepEqual(model.lastCall?.toolResults[0].output, expected);
    assert.deepEqual(await callTool(app, 'get_action', { actionId }, { caller }), expected);
    await assert.rejects(
      callTool(app, 'get_action', { actionId }, { caller: { scopes } }),
      /Unauthorized/,
    );
    await assert.rejects(
      callTool(app, 'get_action', { actionId }, { caller: { user: 'other-session', scopes } }),
      /Action unavailable/,
    );
    await assert.rejects(
      callTool(app, 'propose_report_retry', { ...input, tenantId: 'north' }, { caller }),
      /Invalid input/,
    );
    await assert.rejects(
      callTool(
        app,
        'propose_report_retry',
        { failureId: 'cbe8dc11-04cd-4a3d-8e5a-8262f4cf6ac3' },
        { caller },
      ),
      /Action unavailable/,
    );
    await assert.rejects(
      callTool(app, 'propose_report_retry', input, {
        caller: { ...caller, scopes: ['reports:inspect'] },
      }),
      /Forbidden/,
    );

    await assert.rejects(async () => {
      const anonymous = await connectMcpClient(app);
      try {
        await anonymous.listTools();
      } finally {
        await anonymous.close();
      }
    }, /401|Unauthorized/);
    const wrongClient = await connectMcpClient(app, { token: 'wrong-client' });
    try {
      const denied = await wrongClient.callTool({ name: 'get_action', arguments: { actionId } });
      assert.equal(denied.isError, true);
      assert.equal(denied.structuredContent, undefined);
    } finally {
      await wrongClient.close();
    }

    const client = await connectMcpClient(app, { token: 'fixture-token' });
    try {
      assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), tools);
      const repeated = await client.callTool({ name: 'propose_report_retry', arguments: input });
      assert.deepEqual(repeated.structuredContent, expected);
      const inspected = await client.callTool({ name: 'get_action', arguments: { actionId } });
      assert.deepEqual(inspected.structuredContent, expected);
      const forged = await client.callTool({
        name: 'propose_report_retry',
        arguments: { ...input, approved: true },
      });
      assert.equal(forged.isError, true);
      sessions.delete(caller.user);
      const revoked = await client.callTool({ name: 'get_action', arguments: { actionId } });
      assert.equal(revoked.isError, true);
      assert.equal(revoked.structuredContent, undefined);
    } finally {
      await client.close();
    }
  } finally {
    await app.close();
  }
});
