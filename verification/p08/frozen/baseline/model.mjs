import { decision, histories } from '../../model.mts';

// The nine histories start at approval. Include the proposal and approval
// themselves, then the controls outside the two-variable model.
export function* cases() {
  for (const variant of ['example', 'revision', 'issuance']) {
    function path(id, commands, scope = 'approver') {
      return { key: variant + '/' + id, variant, scope, commands };
    }
    const begin = ['propose', 'approve'];
    for (const { action, permission, steps } of histories())
      yield path(action + '/' + permission, [...begin, ...steps, 'execute']);
    for (const subject of ['principal', 'agent'])
      yield path(subject, [...begin, 'withdraw', 'execute', 'reissue', 'execute'], subject);
    yield path('before-approval', ['propose', 'withdraw', 'reissue', 'approve', 'execute']);
    yield path('other-tenant', [...begin, 'withdraw', 'reissue', 'execute'], 'other');
    if (variant === 'example') continue;
    const cycle = ['withdraw', 'execute', 'reissue', 'execute'];
    yield path('fresh', [
      ...begin,
      ...cycle,
      ...cycle,
      'proposeFresh',
      'approveFresh',
      'execute',
      'executeFresh',
    ]);
    yield path('unbound', ['propose', 'approve', 'install', 'execute']);
    yield path('unrelated', [...begin, 'update', 'execute']);
    yield path('retry', ['propose', 'failApproval', 'approve', 'execute']);
  }
}

export function predict({ key, variant, scope, commands }) {
  let revision = 1;
  let generation = 1;
  let present = true;
  const actions = {};
  let bound = true;
  const steps = commands.map((command) => {
    const ticket = command.endsWith('Fresh') ? 'second' : 'first';
    const op = command.replace(/Fresh$/, '');
    let reply;
    if (op === 'propose') {
      actions[ticket] = { state: 'pending' };
      reply = 'pending';
    }
    const action = actions[ticket];
    if (op === 'approve') {
      action.state = reply = 'approved';
      action.generation = generation;
    } else if (op === 'revokeApproval') action.state = reply = 'revoked';
    else if (op === 'withdraw') {
      present = false;
      reply = 'DELETE';
    } else if (op === 'reissue' || op === 'update') {
      present = true;
      revision++;
      if (op === 'reissue' || variant === 'revision') generation++;
      reply = op === 'update' ? 'UPDATE' : 'INSERT';
    } else if (op === 'install') {
      bound = false;
      reply = 'installed';
    } else if (op === 'failApproval') reply = '23514';
    else if (op === 'execute') {
      const approved = scope === 'approver' ? action.generation : 1;
      const changed = !bound || (scope !== 'other' && generation !== approved);
      const permission = !present ? 'absent' : changed ? 'reissued' : 'original';
      reply = decision({ action: action.state, permission });
      if (reply === 'COMMIT') action.state = 'executed';
    }
    const changes = Number(action.state === 'executed');
    return {
      command,
      reply,
      state: action.state,
      revision: present ? revision : null,
      changes,
      outbox: changes,
      executions: changes,
    };
  });
  return { key, steps };
}
