import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { attemptWrite } from './generation-state.mjs';
import { deliver } from './revision-inbox.mjs';
import { current } from './revision-state.mjs';
import { withReader } from './visibility-reader.mjs';

export const memberId = 'reused';
export const retry = (message, patch = {}) => ({
  ...message,
  messageId: randomUUID(),
  payload: { ...message.payload, ...patch },
});

export function binding({ scope, payload }) {
  return {
    tenant_id: scope.id,
    member_id: payload.memberId,
    generation_id: payload.generationId,
    grant_id: payload.grantId,
  };
}

export function publicRow(message) {
  if (!message || message.payload.role === null) return null;
  const { scope, payload } = message;
  return {
    tenant_id: scope.id,
    member_id: payload.memberId,
    generation_id: payload.generationId,
    version: payload.version,
    role: payload.role,
    action_id: payload.actionId,
    state: 'CONFIRMED',
  };
}

export function withMember(pool, work) {
  return withReader(
    pool,
    async (get) => {
      async function read() {
        const row = await get('/members/' + memberId);
        assert.deepEqual(await get('/members'), row ? [row] : []);
        assert.equal(await get('/count'), row ? 1 : 0);
        return row;
      }
      return work(read);
    },
    { members: true },
  );
}

export async function denied(pool, claim) {
  assert.deepEqual(await attemptWrite(pool, claim), []);
}

export async function allowed(pool, claim) {
  assert.deepEqual(await attemptWrite(pool, claim), [claim.generation_id]);
}

// Each old event gets a new transport ID. Check both the raw and published
// heads after each attempt, including events with the next expected version.
export async function rejectPast(t, source, read, oldMessages, live) {
  const { pool } = source;
  const before = await current(pool);
  const expected = publicRow(live);
  const grants = new Map(oldMessages.map((m) => [m.payload.generationId, binding(m)]));
  const count = async () => (await pool.query('SELECT position FROM stream_head')).rows[0].position;
  const position = await count();
  for (const event of [...oldMessages].reverse()) {
    assert.equal(await deliver(source, retry(event)), 'generation');
    assert.deepEqual(await current(pool), before);
    assert.deepEqual(await read(), expected);
  }
  for (const claim of grants.values()) {
    await denied(pool, claim);
    await denied(pool, { ...claim, generation_id: live.payload.generationId });
    assert.equal(
      await deliver(
        source,
        retry(live, {
          version: live.payload.version + 1,
          role: null,
          actionId: randomUUID(),
          grantId: claim.grant_id,
        }),
      ),
      'binding',
    );
  }
  assert.equal(await count(), position);
  assert.deepEqual(await current(pool), before);
  assert.deepEqual(await read(), expected);
  await allowed(pool, binding(live));
  t.diagnostic(
    `old events blocked=${oldMessages.length}, old grant attempts blocked=${grants.size * 2}, wrong grant messages blocked=${grants.size}, active grant allowed=1`,
  );
}
