// Confirmation tokens for risky changes when the client cannot show a form:
// the tool returns a preview plus a token; calling it again with the same
// arguments and the token performs the change. Tokens are random, single use,
// expire in 10 minutes and are bound to the account and the exact arguments.
import { createHash, randomBytes } from 'node:crypto';

const TTL_MS = 10 * 60_000;

/** Stable hash of tool arguments, ignoring the token itself and key order. */
export function argsHash(tool: string, account: string, args: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.keys(v as object)
          .filter((k) => k !== 'confirm_token')
          .sort()
          .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
      );
    return v;
  };
  return createHash('sha256').update(JSON.stringify([tool, account.toLowerCase(), canonical(args)])).digest('hex');
}

export class ConfirmationTokens {
  readonly #pending = new Map<string, { hash: string; expires: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  issue(hash: string): string {
    this.#sweep();
    const token = `ck_${randomBytes(12).toString('base64url')}`;
    this.#pending.set(token, { hash, expires: this.#now() + TTL_MS });
    return token;
  }

  /** True once for a valid token issued for exactly these arguments. */
  consume(token: string | undefined, hash: string): boolean {
    if (!token) return false;
    const entry = this.#pending.get(token);
    if (!entry) return false;
    this.#pending.delete(token);
    return entry.hash === hash && entry.expires > this.#now();
  }

  #sweep() {
    const now = this.#now();
    for (const [k, v] of this.#pending) if (v.expires <= now) this.#pending.delete(k);
  }
}
