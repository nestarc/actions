import assert from 'node:assert/strict';
import { withReader } from './visibility-reader.mjs';

export const ids = [
  'held-delete',
  'held-edit',
  'keep',
  'local-delete',
  'local-edit',
  'raced',
  'retire',
];

export function withMembers(pool, work) {
  return withReader(
    pool,
    async (get) => {
      async function read() {
        const list = await get('/members');
        assert.equal(await get('/count'), list.length);
        const details = [];
        for (const id of ids) {
          const row = await get('/members/' + id);
          if (row) {
            assert.equal(row.state, 'CONFIRMED');
            assert.equal(row.member_id, id);
            details.push(row);
          }
        }
        assert.equal(await get('/members/unknown'), null);
        assert.deepEqual(list, details);
        return list;
      }
      return work(read);
    },
    { members: true },
  );
}
