// Confirmation tokens for risky changes when the client cannot show a form:
// the tool returns a preview plus a token; calling it again with the same
// arguments and the token performs the change. Tokens are random, single use,
// expire in 10 minutes and are bound to the account, the exact arguments and
// the preview the user was shown: if the notes changed in between, the change
// is not made and a new preview goes out.
import { createHash, randomBytes } from 'node:crypto';

/**
 * How a caller says a risky change was confirmed. `true`: whatever it turns
 * out to be (the user's own terminal). A string: only if the change still
 * matches the preview with this fingerprint. Anything else: not confirmed.
 */
export type Confirmed = boolean | string | undefined;

/** Fingerprint of what the user was asked to confirm, with what the preview leaves out (`covers`). */
export function previewFingerprint(message: string, preview: unknown, covers?: unknown): string {
  return createHash('sha256').update(JSON.stringify([message, preview ?? null, covers ?? null])).digest('hex');
}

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
  readonly #pending = new Map<string, { hash: string; fingerprint: string; expires: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** A token for these arguments and for the preview with this fingerprint. */
  issue(hash: string, fingerprint: string): string {
    this.#sweep();
    const token = `ck_${randomBytes(12).toString('base64url')}`;
    this.#pending.set(token, { hash, fingerprint, expires: this.#now() + TTL_MS });
    return token;
  }

  /**
   * Once, for a valid token issued for exactly these arguments: the
   * fingerprint of the preview it confirms. Otherwise undefined.
   */
  consume(token: string | undefined, hash: string): string | undefined {
    if (!token) return undefined;
    const entry = this.#pending.get(token);
    if (!entry) return undefined;
    this.#pending.delete(token);
    return entry.hash === hash && entry.expires > this.#now() ? entry.fingerprint : undefined;
  }

  #sweep() {
    const now = this.#now();
    for (const [k, v] of this.#pending) if (v.expires <= now) this.#pending.delete(k);
  }
}
