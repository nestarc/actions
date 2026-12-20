# Propose a report retry through NestJS AI and MCP

The same NestJS 12 provider serves two tools through [agent functions](https://docs.nestjs.com/ai/tools) and MCP. The test runs a [fake model](https://docs.nestjs.com/ai/testing) and an [in-memory MCP client](https://docs.nestjs.com/mcp/testing) against the local Actions package. It opens no listener and needs no provider key or database.

## Run

From the repository root, use Node.js 24.23.0 and npm 11.

```sh
npm ci
npm run build
cd examples/nest12
npm ci --ignore-scripts
npm test
```

The example's `.npmrc` makes npm copy the built package into the example's dependency tree. This keeps NestJS 12 separate from the root installation. Rebuild the root and repeat the example's install after changing the package.

## What the test checks

1. A model proposes a retry for a host-issued `failureId`. The host recognizes one specific failed delivery attempt. Its ID stays the same across tool calls and changes on a new failure.
2. The MCP client proposes the same retry and gets the original pending action. Both transports can use `get_action` to read `actionId`, `state`, and `expiresAt`. The internal review summary stays on the server.
3. Missing credentials, an unrelated client, a withdrawn session, insufficient scopes, an unknown failure, and attempts to supply tenant or approval fields are denied.

[ReportTools](./tools.ts) resolves the actor from an authenticated session reference. The AI host supplies `caller.user` and scopes. The MCP verifier supplies the reference and client identity through verified token claims. The action policy checks the grant and target separately. Keep approval and execution in independently authorized host code.

[The test fixtures](./tools.spec.ts) use a fixed test token, one in-memory proposal, and a handler that refuses execution. Replace the verifier, session resolver, policy, and storage before connecting to real users. The test covers the tool boundary only. It does not retry an Outbox event or exercise HTTP middleware, durable transaction handling, or a live identity provider.
