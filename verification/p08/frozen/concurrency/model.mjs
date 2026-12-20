import assert from 'node:assert/strict';

// Gate release and the waiting worker's reply are collected together.
// No intermediate committed state is assumed while the two backends race.
export function* cases() {
  function path(key, ...commands) {
    return { key, commands: ['approve', ...commands] };
  }
  yield path('withdraw', 'waitDelete', 'commitDelete', 'reissue', 'execute');
  yield path('replace', 'waitReplace', 'commitReplace', 'execute');
  yield path('rollback', 'waitDelete', 'rollbackDelete', 'replay');
  yield path('before-lookup', 'waitGrant', 'replaceBeforeLookup');
  const both = ['waitEvent', 'waitWithdrawal'];
  yield path('worker-commit', ...both, 'finish', 'replay', 'reissue', 'replay');
  yield path('worker-rollback', ...both, 'fail', 'execute', 'reissue', 'execute');
}

export function predict({ key, commands }) {
  let grant = 'original';
  let state = 'approved';
  const steps = commands.map((command) => {
    let reply;
    if (command === 'approve') reply = state;
    else if (command.startsWith('wait')) reply = 'waiting';
    else if (command === 'commitDelete' || command === 'commitReplace') {
      // The old-row lookup cannot see a replacement committed during its wait.
      grant = command === 'commitDelete' ? 'absent' : 'reissued';
      reply = 'FORBIDDEN';
    } else if (command === 'replaceBeforeLookup' || command === 'reissue') {
      grant = 'reissued';
      reply = command === 'reissue' ? 'INSERT' : 'STALE_PLAN';
    } else if (command === 'execute') reply = grant === 'absent' ? 'FORBIDDEN' : 'STALE_PLAN';
    else if (command === 'replay') reply = 'REPLAY';
    else {
      assert.ok(['rollbackDelete', 'finish', 'fail'].includes(command));
      if (command !== 'rollbackDelete') grant = 'absent';
      if (command === 'fail') reply = '23514';
      else {
        state = 'executed';
        reply = 'COMMIT';
      }
    }
    const changes = Number(state === 'executed');
    return { command, reply, state, grant, changes, outbox: changes, executions: changes };
  });
  return { key, steps };
}
