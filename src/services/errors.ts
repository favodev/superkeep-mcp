// Errors the model should read and act on. `code` is stable; `data` carries
// what helps the next call (candidates, existing labels, current text…).
import { AuthError } from '../auth/provider.ts';
import { KeepHttpError } from '../protocol/http.ts';
import { previewFingerprint, type Confirmed } from '../safety/confirm.ts';

export type UserErrorCode =
  | 'not_found'
  | 'ambiguous'
  | 'invalid'
  | 'conflict'
  | 'protected'
  | 'read_only'
  | 'hidden'
  | 'limit'
  | 'confirm_required'
  | 'not_saved'
  | 'not_signed_in'
  | 'keychain'
  | 'unsupported';

export class UserError extends Error {
  readonly code: UserErrorCode;
  readonly data: Record<string, unknown> | undefined;

  constructor(code: UserErrorCode, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = 'UserError';
    this.code = code;
    this.data = data;
  }
}

/** Google no longer accepts the saved sign-in, so the user must sign in again (not a network or server problem). */
export function needsSignIn(err: unknown): boolean {
  return (err instanceof AuthError && err.needsSignIn) || (err instanceof KeepHttpError && (err.status === 401 || err.status === 403));
}

/**
 * Stops a change that needs the user's yes, with the question to ask them.
 * `true` goes ahead whatever it turns out to be (the user's own terminal). A
 * fingerprint goes ahead only for the very preview it was given for: if what
 * would change is different now, the question is asked again.
 */
export function requireConfirm(confirmed: Confirmed, message: string, preview: Record<string, unknown>): void {
  if (confirmed === true) return;
  if (typeof confirmed === 'string' && confirmed === previewFingerprint(message, preview)) return;
  throw new UserError('confirm_required', message, { preview });
}
