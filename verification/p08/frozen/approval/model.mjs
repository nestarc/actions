// One approved action. Every replacement has an ID distinct from the binding.
export const initial = { phase: 'ready', grant: 'original' };
export const events = [
  'lookup current',
  'lookup oldRow',
  'change absent',
  'change replaced',
  'finish',
  'abort',
  'pause',
];

// Keep unsafe held states representable. Finish commits based on the phase
// alone, so a lost issuance or an unlocked change cannot be masked here.
export function step({ phase, grant }, event, { ignoreIssuance, ignoreLock } = {}) {
  if (!events.includes(event)) throw new Error('Unknown approval event ' + event);
  let reply = 'idle';
  if (event.startsWith('change ') && (phase !== 'held' || ignoreLock)) {
    grant = event.slice('change '.length);
    reply = 'changed';
  } else if (phase === 'held') {
    if (event === 'finish') {
      phase = 'done';
      reply = 'committed';
    } else if (event === 'abort') {
      phase = 'ready';
      reply = 'rolledBack';
    } else reply = 'waiting';
  } else if (event.startsWith('lookup ')) {
    if (phase === 'done') reply = 'replay';
    else if (grant === 'absent' || (grant === 'replaced' && event === 'lookup oldRow'))
      reply = 'forbidden';
    else if (grant === 'replaced' && !ignoreIssuance) reply = 'stale';
    else {
      phase = 'held';
      reply = 'acquired';
    }
  }
  return { event, reply, phase, grant };
}

export function observe(sequence, state = initial, options) {
  return sequence.map((event) => {
    state = step(state, event, options);
    return state;
  });
}

const lookup = 'lookup current';
const remove = 'change absent';
const replace = 'change replaced';
const serial = {
  execute: [lookup],
  failWrite: [lookup, 'abort'],
  withdraw: [remove],
  replace: [replace],
};
const races = {
  deleteFirst: [remove, 'lookup oldRow'],
  replaceFirst: [replace, 'lookup oldRow'],
  undoDelete: ['pause', lookup, 'finish'],
  replaceBefore: ['pause', replace, lookup],
  workerDelete: [lookup, remove, 'finish', remove],
  workerDeleteFail: [lookup, remove, 'abort', remove],
  workerReplace: [lookup, replace, 'finish', replace],
  workerReplaceFail: [lookup, replace, 'abort', replace],
};

// Explore exactly four commands. Only the first may introduce a race.
// Each branch starts in the state left by its own prefix.
export function reconstruct() {
  const inputs = [];
  const expected = [];
  function visit(state, path) {
    if (path.length === 4) {
      const ops = path.map(({ op }) => op);
      const key = ops.join('/');
      inputs.push({ key, ops });
      expected.push({ key, steps: path });
      return;
    }
    const commands = path.length ? serial : { ...serial, ...races };
    for (const [op, sequence] of Object.entries(commands)) {
      if (op === 'failWrite' && (state.phase !== 'ready' || state.grant !== 'original')) continue;
      if (op === 'withdraw' && state.grant === 'absent') continue;
      const steps = observe(sequence, state);
      if (op === 'execute' && steps[0].reply === 'acquired') steps.push(step(steps[0], 'finish'));
      visit(steps.at(-1), [...path, { op, steps }]);
    }
  }
  visit(initial, []);
  return { inputs, expected };
}
