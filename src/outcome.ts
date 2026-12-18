import { ActionError } from './errors';

export interface ActionFailure {
  readonly actionId: string;
  readonly code: 'UNAVAILABLE' | 'EXPIRED' | 'STALE_PLAN' | 'CHECK_STATUS' | 'OUTCOME_UNKNOWN';
  readonly next: 'stop' | 'new_proposal' | 'inspect';
}

/**
 * Map a failed operation on an ID already known to the caller. A lost database
 * response may have followed a commit. Never instruct an automatic retry.
 */
export function describeActionFailure(actionId: string, error: unknown): ActionFailure {
  if (error instanceof ActionError) {
    switch (error.code) {
      case 'EXPIRED':
      case 'STALE_PLAN':
        return { actionId, code: error.code, next: 'new_proposal' };
      case 'APPROVAL_REQUIRED':
      case 'INVALID_STATE':
      case 'CONFLICT':
        return { actionId, code: 'CHECK_STATUS', next: 'inspect' };
      default:
        return { actionId, code: 'UNAVAILABLE', next: 'stop' };
    }
  }
  return { actionId, code: 'OUTCOME_UNKNOWN', next: 'inspect' };
}
