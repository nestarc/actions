import { AgentFunction, type AgentFunctionContext } from '@nestjs/ai';
import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import { ActionError, ActionsService, type ActionStatus, type Actor } from '@nestarc/actions';
import { z } from 'zod';

export abstract class HostSessions {
  abstract resolve(reference: string): Actor | undefined;
}

type Context = AgentFunctionContext<unknown, unknown> | McpContext<unknown>;
export const proposal = z.strictObject({ failureId: z.uuid() });
const lookup = z.strictObject({ actionId: z.uuid() });
const receipt = z.strictObject({
  actionId: z.uuid(),
  state: z.enum(['pending', 'approved', 'rejected', 'revoked', 'executed', 'expired']),
  expiresAt: z.number().int(),
});

async function publicStatus(request: Promise<ActionStatus>) {
  try {
    const { actionId, state, expiresAt } = await request;
    return { actionId, state, expiresAt };
  } catch (error) {
    if (
      error instanceof ActionError &&
      ['FORBIDDEN', 'NOT_FOUND', 'CONFLICT'].includes(error.code)
    ) {
      throw new NotFoundException('Action unavailable');
    }
    throw error;
  }
}

const proposeTool = {
  name: 'propose_report_retry',
  description: 'Request human review for one failed report delivery.',
  scopes: ['reports:propose', 'reports:inspect'],
  inputSchema: proposal,
};
const getTool = {
  name: 'get_action',
  description: 'Check the status of one of your proposals.',
  scopes: ['reports:inspect'],
  inputSchema: lookup,
};

@Injectable()
export class ReportTools {
  constructor(
    private readonly actions: ActionsService,
    private readonly sessions: HostSessions,
  ) {}

  private actor(ctx: Context) {
    // The host supplies caller.user. Only the MCP verifier supplies token claims.
    const ref = 'kind' in ctx ? ctx.authInfo?.extra?.sessionRef : ctx.user;
    const actor = typeof ref === 'string' && this.sessions.resolve(ref);
    if (!actor || ('kind' in ctx && actor.agentId !== ctx.authInfo?.clientId)) {
      throw new UnauthorizedException();
    }
    return actor;
  }

  @AgentFunction(proposeTool)
  @Tool({ ...proposeTool, outputSchema: receipt, annotations: { destructiveHint: false } })
  async propose(input: z.infer<typeof proposal>, ctx: Context) {
    // The host assigns a distinct failure ID to each failed delivery attempt.
    const key = 'retry:' + input.failureId;
    return publicStatus(this.actions.propose(this.actor(ctx), 'report.retry', key, input));
  }

  @AgentFunction(getTool)
  @Tool({ ...getTool, outputSchema: receipt, annotations: { readOnlyHint: true } })
  async get({ actionId }: z.infer<typeof lookup>, ctx: Context) {
    return publicStatus(this.actions.get(this.actor(ctx), actionId));
  }
}
