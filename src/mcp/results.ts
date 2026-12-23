// Tool results: typed structuredContent plus the same data as text, and errors
// that tell the model what to do next.
import type { CallToolResult } from '@modelcontextprotocol/server';
import { AuthError } from '../auth/provider.ts';
import { scrubSecrets } from '../auth/secrets.ts';
import { KeepHttpError } from '../protocol/http.ts';
import { UserError } from '../services/errors.ts';

/** What the reading tools share out between the notes they return: about 25,000 tokens in one result. */
export const MAX_RESULT_CHARS = 90_000;

export function ok(structured: Record<string, unknown>, text?: string): CallToolResult {
  return { content: [{ type: 'text', text: text ?? JSON.stringify(structured) }], structuredContent: structured };
}

export function fail(code: string, message: string, data?: unknown): CallToolResult {
  const extra = data === undefined ? '' : `\n${JSON.stringify(data)}`;
  return { content: [{ type: 'text', text: `${code}: ${message}${extra}` }], isError: true };
}

export const NOT_SIGNED_IN =
  "Google Keep is not connected yet. Call keep_login with the email of the user's Google account (ask the user if you do not know it): it opens Google's sign-in page on their computer. Then try again.";

export const LOGIN_HINT = 'Ask the user to run `npx superkeep-mcp login` in a terminal (it opens Google sign-in in their browser), then try again.';

export const SIGN_IN_AGAIN = "Call keep_login, without an email, to sign in again as the same account: it opens Google's sign-in page on the user's computer. Then try again.";

/** What went wrong, for a result that is not itself an error. */
export const errorText = (err: unknown): string => (errorResult(err).content[0] as { text: string }).text;

/** Turns any thrown error into an actionable tool error. Never leaks secrets or stack traces. */
export function errorResult(err: unknown): CallToolResult {
  if (err instanceof UserError) return fail(err.code, err.message, err.data);
  if (err instanceof AuthError) {
    if (/^HTTP 5/.test(err.code)) return fail('keep_unavailable', `Google's sign-in service answered ${err.code.slice(5)}. Try again in a moment.`);
    return fail('auth', err.needsSignIn ? `${err.message} ${SIGN_IN_AGAIN}` : err.message);
  }
  if (err instanceof KeepHttpError) {
    if (err.status === 429) return fail('rate_limited', `Google is rate limiting requests. Wait ${Math.ceil((err.retryAfterMs ?? 30_000) / 1000)} seconds and try again.`);
    if (err.status === 401 || err.status === 403) return fail('auth', `Google refused the request (${err.status}). ${SIGN_IN_AGAIN}`);
    return fail('keep_unavailable', `Google Keep answered ${err.status}. Try again in a moment.`);
  }
  // Text SuperKeep did not write: nothing that looks like a credential goes through.
  const message = scrubSecrets(err instanceof Error ? err.message : String(err));
  return fail('internal', `Unexpected error: ${message.slice(0, 300)}`);
}
