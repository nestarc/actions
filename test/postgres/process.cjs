// Complete the transaction, then terminate before a caller receives a receipt.
const { PostgresActionStore } = require('@nestarc/actions/postgres');
const { ActionsService } = require('@nestarc/actions');
const { RoleChange, authorize } = require('../../examples/role-change.cjs');
const { actor, runtimePool } = require('./fixture.cjs');
const [schema, id] = process.argv.slice(2);
const service = new ActionsService([new RoleChange()], {
  authorize,
  store: new PostgresActionStore(runtimePool(schema)),
});
service.execute(actor, id).then(
  () => process.exit(42),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
