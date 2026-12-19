// Start immediately after a valid approval. Only the original approver's
// permission changes. A new issuance never restores the original one.
type State = {
  action: 'approved' | 'revoked' | 'executed';
  permission: 'original' | 'absent' | 'reissued';
};
type Step = 'withdraw' | 'reissue' | 'revokeApproval' | 'execute';
type Trace = State & { steps: Step[] };

export function decision({ action, permission }: State) {
  if (action === 'executed') return 'REPLAY';
  if (action === 'revoked') return 'APPROVAL_REQUIRED';
  if (permission === 'absent') return 'FORBIDDEN';
  if (permission === 'reissued') return 'STALE_PLAN';
  return 'COMMIT';
}

// Enumerate one shortest history per reachable state. Failed attempts and
// receipt lookups leave both state variables unchanged.
export function histories(): Trace[] {
  const queue: Trace[] = [{ action: 'approved', permission: 'original', steps: [] }];
  const seen = new Map<string, Trace>();
  for (const trace of queue) {
    const { action, permission, steps } = trace;
    const key = `${action}/${permission}`;
    if (seen.has(key)) continue;
    seen.set(key, trace);

    if (permission === 'absent') {
      queue.push({ action, permission: 'reissued', steps: [...steps, 'reissue'] });
    } else {
      queue.push({ action, permission: 'absent', steps: [...steps, 'withdraw'] });
      if (action === 'approved') {
        queue.push({ action: 'revoked', permission, steps: [...steps, 'revokeApproval'] });
      }
    }
    if (decision(trace) === 'COMMIT') {
      queue.push({ action: 'executed', permission, steps: [...steps, 'execute'] });
    }
  }
  return [...seen.values()];
}
