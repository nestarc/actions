import assert from 'node:assert/strict';

export const initial = {
  member: { generation: 0, version: 0, retired: false },
  journal: { epoch: 0, staged: 0, certified: 0, visible: 0 },
  producer: { time: 0, authorized: true, backup: null },
  provider: { receipt: null, applications: 0 },
};

// A fault changes one transition rule. A normal replay never derives a fault from its key.
export function member(state, [op, generation, version], fault) {
  const ignored = { state, reply: 'ignored' };
  if (generation !== state.generation) return ignored;
  if (op === 'issue') {
    if (!state.retired) return ignored;
    const next = fault === 'reuse-generation' ? generation : generation + 1;
    return { state: { generation: next, version: 0, retired: false }, reply: 'created' };
  }
  assert.ok(op === 'erase' || op === 'update');
  if (state.retired || version !== state.version) return ignored;
  const retired = op === 'erase';
  return {
    state: { generation, version: version + 1, retired },
    reply: retired ? 'deleted' : 'updated',
  };
}

export function journal(state, [op, epoch, position, verified], fault) {
  const { staged, certified } = state;
  const required = op === 'append' ? staged + 1 : op === 'confirm' ? staged : certified;
  if (
    epoch !== state.epoch ||
    (position !== required && fault !== 'skip-position') ||
    (!verified && fault !== 'skip-digest')
  ) {
    return { state, reply: 'rejected' };
  }
  switch (op) {
    case 'append':
      return { state: { ...state, staged: staged + 1 }, reply: 'staged' };
    case 'confirm':
      return { state: { ...state, certified: staged }, reply: 'acknowledged' };
    case 'expose': {
      const visible = fault === 'publish-unconfirmed' ? staged : certified;
      return { state: { ...state, visible }, reply: 'published' };
    }
    case 'restore':
    case 'promote': {
      const elect = op === 'promote';
      const next = elect && fault !== 'reuse-epoch' ? epoch + 1 : epoch;
      return {
        state: { epoch: next, staged: certified, certified, visible: certified },
        reply: elect ? 'elected' : 'restored',
      };
    }
    default:
      assert.fail(op);
  }
}

// A private copy may report either grant value. Only verified history can authorize execution.
export function producer(state, [op, value], deadline, fault) {
  let { time, authorized, backup } = state;
  let reply = 'skipped';
  switch (op) {
    case 'wait':
      time++;
      break;
    case 'withdraw':
      authorized = false;
      break;
    case 'load':
      backup = value;
      if (fault === 'trust-backup-authority') authorized = backup;
      if (fault === 'reset-clock') time = 0;
      break;
    case 'verify':
      if (value) backup = null;
      break;
    case 'execute':
      if (backup === null && authorized && time < deadline) {
        authorized = false;
        reply = 'wrote';
      }
      break;
    default:
      assert.fail(op);
  }
  return { state: { time, authorized, backup }, reply };
}

export function provider(state, [op, payload, result], fault) {
  if (op === 'disconnect' || op === 'restart') {
    // Committed effects survive even the deliberate loss of a provider receipt.
    const forget = op === 'restart' && fault === 'forget-provider-receipt';
    return { state: forget ? { ...state, receipt: null } : state, reply: 'silent' };
  }
  assert.equal(op, 'submit');
  if (!state.receipt) {
    return {
      state: { receipt: { payload, result }, applications: state.applications + 1 },
      reply: 'applied',
      result,
    };
  }
  if (state.receipt.payload !== payload) return { state, reply: 'conflict' };
  return { state, reply: 'replayed', result: state.receipt.result };
}

export function replay({ key, machine, deadline, events, records, edit }, fault) {
  const advance = {
    member,
    journal,
    provider,
    producer: (s, e) => producer(s, e, deadline, fault),
  };
  let state = initial[machine];
  const steps = events.map((event) => {
    const step = advance[machine](state, event, fault);
    state = step.state;
    return step;
  });
  if (records) {
    assert.equal(machine, 'journal');
    assert.ok(records.length >= state.certified, 'Missing certified record');
    let recovered = initial.member;
    for (const event of [...records.slice(0, state.certified), edit]) {
      const step = member(recovered, event, fault);
      steps.push(step);
      recovered = step.state;
    }
  }
  return { key, steps };
}
