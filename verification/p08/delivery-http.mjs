import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { envelope } from './delivery.mjs';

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

function receiverStatus(result) {
  if (result.unavailable) return 503;
  if (result.conflict) return 409;
  if (result.retired) return 204;
  const current = result.rows.find((row) => row.id === result.receipt.id);
  if (current.status !== 'COMPLETED') return 503;
  // Cleanup can update a retained receipt's xmin after its original commit.
  if (result.writes) assert.equal(current.writer, current.xid);
  return 204;
}

// Transport redelivery after Outbox has already marked the original event SENT.
export async function redeliver(inbox, archived, expectedStatus = 204) {
  let result;
  await serve(
    async (message) => {
      assert.deepEqual(message, archived);
      result = await inbox.receive(message, false);
      return receiverStatus(result);
    },
    async (port) => assert.equal(await post(port, archived), expectedStatus),
  );
  return result;
}

export async function deliver(outbox, inbox, fault) {
  const copies = fault === 'burst' ? 8 : 1;
  const sent = [];
  const received = [];
  let status, transportError;

  async function receive(message) {
    const result = await inbox.receive(message, fault === 'rollback');
    received.push({ message, ...result });
    return receiverStatus(result);
  }

  // Read the receiver's entire HTTP response before cutting the publisher's connection.
  const expectedStatus =
    fault === 'changed' ? 409 : ['rollback', 'unavailable'].includes(fault) ? 503 : 204;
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
