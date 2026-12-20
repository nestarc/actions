export type ActionErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_IDENTITY'
  | 'INVALID_CONFIGURATION'
  | 'UNKNOWN_ACTION'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'APPROVAL_REQUIRED'
  | 'EXPIRED'
  | 'STALE_PLAN'
  | 'CONFLICT'
  | 'INVALID_STATE'
  | 'STORAGE_REQUIRED'
  | 'UNSUPPORTED_VERSION';

/** Safe for programmatic handling. No input, identity or database details in the message. */
export class ActionError extends Error {
  constructor(readonly code: ActionErrorCode) {
    super(code);
    this.name = 'ActionError';
  }
}
