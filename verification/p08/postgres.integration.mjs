import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ActionError } from '@nestarc/actions';
import { actor, fixture, input, name, reviewer } from '../../tests/postgres/fixture.cjs';
import { installCandidate } from './candidate.mjs';
import { rejection } from './postgres-helpers.mjs';
import { check, load } from './frozen/replay.mjs';

const subjects = {
  approver: [reviewer.approverId, 'members.approveRole'],
  principal: [actor.principalId, name],
  agent: [actor.agentId, name],
};

async function observe(db, service, id, storedState) {
  const before = await service.get(actor, id);
  assert.equal(before.state, storedState);
  let receipt, outcome;
  try {
    receipt = await service.execute(actor, id);
    outcome = before.state === 'executed' ? 'REPLAY' : 'COMMIT';
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    outcome = error.code;
  }

  const after = await service.get(actor, id);
  if (outcome === 'COMMIT' || outcome === 'REPLAY') {
    assert.ok(receipt);
    assert.equal(receipt.actionId, id);
    assert.equal(receipt.state, 'executed');
    assert.deepEqual(receipt.result, input);
    assert.deepEqual(after, receipt);
  }
  if (outcome !== 'COMMIT') assert.deepEqual(after, before);
  const n = Number(after.state === 'executed');
  assert.deepEqual(await db.counts(), { changes: n, outbox: n, executions: n });
  const { rows } = await db.owner.query(
    'SELECT role FROM demo_members WHERE tenant_id=$1 AND member_id=$2',
    [actor.tenantId, input.memberId],
  );
  assert.equal(rows[0].role, n ? input.role : 'member');
  return outcome;
}

const predicate = 'tenant_id=$1 AND subject_type=$2 AND subject_id=$3 AND permission=$4';

// Use the service and the permission triggers for every transition. Read the
// committed state separately because a withdrawn principal cannot inspect it.
async function run(t, { key, variant, scope, commands }) {
  const db = await fixture(t);
  let service = db.service;
  if (variant !== 'example' && !commands.includes('install'))
    service = await installCandidate(db, variant);
  const subject = scope === 'other' ? 'approver' : scope;
  const permission = [
    scope === 'other' ? 'tenant-b' : actor.tenantId,
    subject,
    ...subjects[subject],
  ];
  const revisions = new Map();
  const tickets = {};
  const states = {};
  const steps = [];

  async function change(sql) {
    const result = await db.owner.query(sql, permission);
    assert.equal(result.rowCount, 1);
    return result.command;
  }

  async function invoke(op, ticket) {
    const id = tickets[ticket];
    switch (op) {
      case 'propose': {
        const proposal = await service.propose(actor, name, ticket, input);
        assert.ok(proposal.actionId);
        if (ticket === 'ticket-2') assert.notEqual(proposal.actionId, tickets['ticket-1']);
        tickets[ticket] = proposal.actionId;
        return proposal.state;
      }
      case 'approve':
      case 'revokeApproval':
        return (await service.decide(reviewer, id, op === 'approve' ? 'approve' : 'revoke')).state;
      case 'failApproval': {
        await db.owner.query(
          "ALTER TABLE nestarc_action_events ADD CONSTRAINT fail_approval CHECK (state <> 'approved')",
        );
        const error = await rejection(service.decide(reviewer, id, 'approve'));
        assert.equal(error.code, '23514');
        assert.equal(error.constraint, 'fail_approval');
        assert.equal((await service.get(actor, id)).state, 'pending');
        await db.owner.query('ALTER TABLE nestarc_action_events DROP CONSTRAINT fail_approval');
        return error.code;
      }
      case 'withdraw':
        return change('DELETE FROM demo_permissions WHERE ' + predicate);
      case 'reissue':
        return change(
          'INSERT INTO demo_permissions (tenant_id, subject_type, subject_id, permission) VALUES ($1,$2,$3,$4)',
        );
      case 'update':
        return change('UPDATE demo_permissions SET lock_marker=false WHERE ' + predicate);
      case 'install':
        service = await installCandidate(db, variant);
        return 'installed';
      case 'execute':
        if (['principal', 'agent'].includes(scope) && steps.at(-1).revision === null) {
          const error = await rejection(service.execute(actor, id));
          assert.ok(error instanceof ActionError);
          assert.equal(error.code, 'FORBIDDEN');
          return error.code;
        }
        return observe(db, service, id, states[ticket]);
      default:
        throw new Error('Unexpected command ' + op);
    }
  }

  for (const command of commands) {
    const ticket = command.endsWith('Fresh') ? 'ticket-2' : 'ticket-1';
    const reply = await invoke(command.replace(/Fresh$/, ''), ticket);
    const {
      rows: [action],
    } = await db.store.transaction(actor.tenantId, true, ({ tx }) =>
      tx.query('SELECT state,result FROM nestarc_actions WHERE tenant_id=$1 AND action_id=$2', [
        actor.tenantId,
        tickets[ticket],
      ]),
    );
    assert.deepEqual(action.result, action.state === 'executed' ? input : null);
    states[ticket] = action.state;
    const {
      rows: [current],
    } = await db.owner.query('SELECT version FROM demo_permissions WHERE ' + predicate, permission);
    if (current && !revisions.has(current.version))
      revisions.set(current.version, revisions.size + 1);
    const revision = current ? revisions.get(current.version) : null;
    const { changes, outbox, executions } = await db.counts();
    steps.push({ command, reply, state: action.state, revision, changes, outbox, executions });
  }
  return { key, steps };
}

const { inputs } = load('baseline');
const actual = [];
for (const [i, path] of inputs.entries()) {
  test('P08-1 / ' + path.key, async (t) => {
    actual[i] = await run(t, path);
  });
}
after(() => check('baseline', inputs, actual));
