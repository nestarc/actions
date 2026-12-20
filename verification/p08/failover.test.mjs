import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import {
  append,
  history,
  initial,
  install,
  outage,
  promote,
  query,
  read,
  replicate,
} from './cluster.mjs';

const observe = checkpoints('failover');

test('P08-18 / only a complete matching archive may take over', async (t) => {
  await install(t);
  for (const event of history.slice(0, 2)) await append(initial, event, { mirror: true });
  const head = () => query('W', 'SELECT owner,epoch,pos,digest FROM fence');
  async function inspect(op) {
    const [{ owner, epoch, pos }] = await head();
    observe(op, { owner, epoch, pos });
  }
  await inspect('mirror first two');
  await t.test('synchronous publication waits for a durable second copy', async () => {
    const before = await head();
    await outage('B', async () => {
      await assert.rejects(append(initial, history[2], { mirror: true }), { code: '55000' });
      assert.deepEqual(await read(initial), history.slice(0, 2));
      assert.deepEqual(await head(), before);
      await inspect('mirror while B offline');
    });
  });
  await t.test(
    'asynchronous lag would revive an old admin. Without the primary, stop',
    async () => {
      await append(initial, history[2]);
      await append(initial, history[3]);
      await assert.rejects(append(initial, history[3], { mirror: true }), /Incomplete/);
      const before = await head();
      const [stale] = await query('B', 'SELECT body FROM entries ORDER BY pos DESC LIMIT 1');
      assert.deepEqual(JSON.parse(stale.body), history[1]);
      await outage('A', async () => {
        await assert.rejects(promote(initial), /Incomplete/);
        await assert.rejects(read(initial), { code: '55000' });
        await assert.rejects(replicate(initial), { code: '55000' });
      });
      assert.deepEqual(await head(), before);
      await inspect('promote lagging B');
      assert.equal(observe('catch up', await replicate(initial)), 4);
      assert.equal(await append(initial, history[3], { mirror: true }), 4);
    },
  );
  await t.test(
    'reject a hole or a forged body even with identical final position and digest',
    async () => {
      const before = await head();
      await query('B', 'DELETE FROM entries WHERE pos=3');
      await assert.rejects(promote(initial), /Incomplete/);
      await replicate(initial);
      await query('B', "UPDATE entries SET body='{}' WHERE pos=2");
      await assert.rejects(promote(initial), /corrupt/);
      await inspect('promote incomplete and corrupt B');
      assert.deepEqual(await head(), before);
      await query('B', 'DELETE FROM entries WHERE pos=2');
      await replicate(initial);
      const restored = await read(initial);
      assert.deepEqual(restored, history);
      observe(
        'repaired stream',
        restored.map((e) => e.id),
      );
    },
  );
  await t.test('the witness is mandatory even with both payload copies', async () => {
    await outage('W', async () => {
      await assert.rejects(read(initial), { code: '55000' });
      await assert.rejects(
        promote(initial),
        (err) => observe('promote while witness offline', err.code) === '55000',
      );
      await assert.rejects(append(initial, history[0]), { code: '55000' });
    });
  });
});
