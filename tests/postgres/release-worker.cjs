const assert = require('node:assert/strict');
const { actor, reviewer, runtimePool } = require('./fixture.cjs');
const { createReviewWorker } = require('../../examples/release-review.cjs');
const { ActionError } = require('../../dist/core');

// One fixed test delegation for the candidate shared by the Nest host and this worker.
function authorize(check) {
  if (
    check.name !== 'releases.review' ||
    check.permission !== 'releases.review' ||
    check.input.candidateId !== 'actions-1' ||
    !Object.keys(actor).every((key) => actor[key] === check.actor[key])
  )
    return false;
  if (!['propose', 'inspect'].includes(check.phase) && check.approverId !== reviewer.approverId)
    return false;
  return { allowed: true, version: 'grant-1' };
}

async function main(schema, actionId) {
  for (const name of ['@nestjs/common', '@nestjs/core', 'reflect-metadata', 'rxjs']) {
    assert.throws(() => require.resolve(name), { code: 'MODULE_NOT_FOUND' });
  }
  const pool = runtimePool(schema);
  try {
    const execute = createReviewWorker(pool, authorize);
    return await execute(actor, actionId);
  } catch (error) {
    if (error instanceof ActionError) return { code: error.code };
    throw error;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main(...process.argv.slice(2)).then((result) => console.log(JSON.stringify(result)));
}
module.exports = { authorize };
