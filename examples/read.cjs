require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { Action, ActionsModule, ActionsService } = require('@nestarc/actions');

class GetReport {
  execute({ input }) {
    return { reportId: input.reportId, status: 'ready' };
  }
}
Action({
  name: 'reports.get',
  permission: 'reports.read',
  mode: 'read',
  parse(input) {
    if (Object.keys(input).length !== 1 || typeof input.reportId !== 'string') throw new Error();
    return input;
  },
})(GetReport);

async function main() {
  // Fixed demo identities. A real host resolves both credentials and the current grant.
  const session = {
    tenantId: 'one',
    principalId: 'user-1',
    agentId: 'agent-1',
    grantId: 'grant-1',
  };
  const app = await NestFactory.createApplicationContext(
    ActionsModule.register({
      actions: [GetReport],
      authorize: ({ actor, input, permission }) =>
        Object.keys(session).every((key) => session[key] === actor[key]) &&
        permission === 'reports.read' &&
        input.reportId === 'report-1'
          ? { allowed: true, version: '1' }
          : false,
    }),
    { logger: false, abortOnError: false },
  );
  try {
    const service = app.get(ActionsService);
    console.log(await service.read(session, 'reports.get', { reportId: 'report-1' }));
  } finally {
    await app.close();
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
