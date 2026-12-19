import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { envelope, receiver, sender } from './delivery.mjs';

function post(port, message) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', agent: false }, (res) => {
      res.on('error', reject);
      res.on('end', () => resolve(res.statusCode));
      res.resume();
    });
    req.setTimeout(10000, () => req.destroy(new Error('Delivery timed out')));
    req.on('error', reject);
    req.end(JSON.stringify(message));
  });
}

// Surface server failures outside publish(). Outbox deliberately catches
// transport errors, so a failed server assertion could otherwise look like loss.
async function serve(reply, run) {
  let failure;
  const server = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const status = await reply(JSON.parse(body));
      if (status === null) res.destroy();
      else res.writeHead(status).end();
    } catch (error) {
      failure = error;
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(server.address().port);
  } catch (error) {
    failure ??= error;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  if (failure) throw failure;
}

async function deliver(outbox, inbox, fault) {
  const copies = fault === 'burst' ? 8 : 1;
  const sent = [];
  const received = [];
  let status, transportError;

  async function receive(message) {
    const result = await inbox.receive(message, fault === 'rollback');
    received.push({ message, ...result });
    if (result.conflict) return 409;
    const current = result.rows.find((row) => row.id === result.receipt.id);
    if (current.status !== 'COMPLETED') return 503;
    assert.equal(current.writer, current.xid);
    return 204;
  }

  // Read the receiver's entire HTTP response before cutting the publisher's connection.
  const expectedStatus = fault === 'changed' ? 409 : fault === 'rollback' ? 503 : 204;
  async function relay(port, message) {
    const responses = await Promise.all(Array.from({ length: copies }, () => post(port, message)));
    assert.deepEqual(responses, Array(copies).fill(expectedStatus));
    return fault === 'drop' ? null : responses[0];
  }

  async function publish(port, record) {
    const message = envelope(record);
    if (fault === 'new-id') message.messageId = randomUUID();
    if (fault === 'changed') message.payload.role = 'member';
    sent.push(message);
    try {
      status = await post(port, message);
      if (status !== 204) throw new Error('HTTP ' + status);
    } catch (error) {
      transportError = error;
      throw error;
    }
  }

  await serve(receive, (origin) =>
    serve(
      (message) => relay(origin, message),
      (proxy) => outbox.poll((record) => publish(proxy, record)),
    ),
  );
  assert.equal(sent.length, 1);
  assert.equal(received.length, copies);
  const [result] = received;
  for (const copy of received) assert.deepEqual(copy, result);
  assert.deepEqual(result.message, sent[0]);
  const expected = structuredClone(outbox.message);
  if (fault === 'new-id') {
    assert.notEqual(result.message.messageId, expected.messageId);
    expected.messageId = result.message.messageId;
  }
  if (fault === 'changed') expected.payload.role = 'member';
  assert.deepEqual(result.message, expected);
  if (fault === 'drop') {
    assert.equal(status, undefined);
    assert.equal(transportError?.code, 'ECONNRESET');
  } else {
    assert.equal(status, expectedStatus);
    assert.equal(transportError?.message, status === 204 ? undefined : 'HTTP ' + status);
  }
  return {
    ...result,
    error: transportError?.message,
    response: status ?? '204 → ECONNRESET',
    copies,
  };
}

function checkHistory(row, message, attempts) {
  assert.deepEqual(row, {
    id: row.id,
    message_id: message.messageId,
    status: 'COMPLETED',
    attempt_count: attempts,
    xid: row.xid,
    writer: row.xid,
    tenant_id: message.scope.id,
    action_id: message.payload.actionId,
    member_id: message.payload.memberId,
    role: message.payload.role,
  });
}

const cases = [
  ['normal delivery', ['ack']],
  ['lost response after commit', ['drop', 'ack']],
  ['three lost responses in succession', ['drop', 'drop', 'drop', 'ack']],
  ['permission reissued, eight concurrent copies of the retry', ['drop', 'reissue', 'burst']],
  ['rollback, successful retry with lost response, then redelivery', ['rollback', 'drop', 'ack']],
  ['same identity with changed content conflicts', ['drop', 'changed', 'ack']],
  ['control: replacing the message ID repeats the business change', ['drop', 'new-id']],
];

for (const [name, steps] of cases) {
  test(name, async (t) => {
    const outbox = await sender(t);
    const inbox = await receiver(t);
    let retries = 0;
    let attempts = 0;
    let lastError = null;
    let inboxId;
    let completed;
    for (const step of steps) {
      if (step === 'reissue') {
        await outbox.reissuePermission();
        await outbox.replay();
        continue;
      }
      const result = await deliver(outbox, inbox, step);
      const { receipt, writes, claims, message, rows, response } = result;
      if (result.error) {
        lastError = result.error;
        retries++;
      }
      const state = result.error ? 'PENDING' : 'SENT';
      await outbox.check(state, retries, lastError);
      if (step === 'changed') {
        assert.equal(result.conflict, 'IDENTITY_CONFLICT');
        assert.equal(writes, 0);
        assert.deepEqual(await inbox.snapshot(), [completed]);
        t.diagnostic(`HTTP ${response}, IDENTITY_CONFLICT, Outbox ${state}`);
        continue;
      }
      const fresh = !inboxId || step === 'new-id';
      assert.equal(receipt.kind, fresh ? 'accepted' : 'duplicate');
      assert.equal(receipt.status, fresh ? 'PENDING' : completed ? 'COMPLETED' : 'RETRYABLE');
      if (step === 'new-id') {
        assert.notEqual(receipt.id, inboxId);
        t.diagnostic(`publisher replaced the original event ID with ${message.messageId}`);
      } else {
        inboxId ??= receipt.id;
        assert.equal(receipt.id, inboxId);
      }
      const shouldRun = fresh || !completed;
      assert.equal(claims, Number(shouldRun));
      assert.equal(writes, Number(shouldRun));
      attempts += writes;
      const row = rows.find((entry) => entry.id === receipt.id);
      assert.equal(rows.length, step === 'new-id' ? 2 : 1);
      assert.ok(row);
      if (step === 'rollback') {
        assert.equal(row.message_id, message.messageId);
        assert.equal(row.status, 'RETRYABLE');
        assert.equal(row.attempt_count, 1);
        assert.equal(row.writer, null);
      } else {
        checkHistory(row, message, step === 'new-id' ? 1 : attempts);
        if (completed)
          assert.deepEqual(
            rows.find((entry) => entry.id === inboxId),
            completed,
          );
        completed ??= row;
      }
      t.diagnostic(
        `${response}, copies=${result.copies}, Outbox ${state} retries=${retries}, ` +
          `Inbox ${receipt.id} ${receipt.kind} ${row.status}, writes=${writes}, committed=` +
          rows.filter((entry) => entry.writer).length +
          `, writer XID=${row.writer}`,
      );
      assert.deepEqual(await inbox.snapshot(), rows);
      if (step === 'drop') await outbox.replay();
    }
    let extra = 0;
    await outbox.poll(() => extra++);
    assert.equal(extra, 0);
    await outbox.replay();
    await outbox.check('SENT', retries, lastError);
  });
}
