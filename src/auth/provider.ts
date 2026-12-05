// CredentialProvider: where Keep access tokens come from. Phase 1 has the
// master-token provider; phase 2 adds a browser-session provider behind the
// same interface, so tools never care which one is in use.
import { describeAuthError, performOAuth, type AuthPoster, postAuth } from './google-auth.ts';
import type { StoredCredential } from './keychain.ts';

export interface CredentialProvider {
  readonly email: string;
  /** A valid access token (cached in memory, refreshed before it expires). */
  accessToken(): Promise<string>;
  /** Forget the cached token, e.g. after a 401. */
  invalidate(): void;
}

export class AuthError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }

  /** Signing in again can fix it (a revoked or expired token), unlike an administrator's block or an outage. */
  get needsSignIn(): boolean {
    return !/^HTTP 5/.test(this.code) && this.code !== 'ServiceDisabled' && this.code !== 'DeviceManagementRequiredOrSyncDisabled';
  }
}

const REFRESH_MARGIN_MS = 5 * 60_000;

export class MasterTokenProvider implements CredentialProvider {
  readonly email: string;
  #cred: StoredCredential;
  readonly #post: AuthPoster;
  readonly #reload: (() => StoredCredential | null) | undefined;
  readonly #now: () => number;
  #token: string | undefined;
  #expiresAt = 0;
  #inflight: Promise<string> | undefined;

  /**
   * `reload` reads the stored credential again: when Google refuses the master
   * token and a newer one was saved since (keep_login or `superkeep-mcp login`
   * in another process), the provider switches to it without a restart.
   */
  constructor(cred: StoredCredential, opts: { post?: AuthPoster; now?: () => number; reload?: () => StoredCredential | null } = {}) {
    this.email = cred.email;
    this.#cred = cred;
    this.#post = opts.post ?? postAuth;
    this.#now = opts.now ?? Date.now;
    this.#reload = opts.reload;
  }

  async accessToken(): Promise<string> {
    if (this.#token && this.#now() < this.#expiresAt - REFRESH_MARGIN_MS) return this.#token;
    this.#inflight ??= this.#refresh().finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  invalidate(): void {
    this.#token = undefined;
    this.#expiresAt = 0;
  }

  async #refresh(): Promise<string> {
    let res = await performOAuth(this.#cred.email, this.#cred.masterToken, this.#cred.androidId, {}, this.#post);
    if (!res.fields.Auth) {
      const newer = this.#reload?.();
      if (newer && newer.masterToken !== this.#cred.masterToken) {
        this.#cred = newer;
        res = await performOAuth(newer.email, newer.masterToken, newer.androidId, {}, this.#post);
      }
    }
    const token = res.fields.Auth;
    if (!token) throw new AuthError(describeAuthError(res.fields), res.fields.Error ?? `HTTP ${res.status}`);
    const expiry = Number(res.fields.Expiry);
    this.#expiresAt = Number.isFinite(expiry) && expiry > 0 ? expiry * 1000 : this.#now() + 3600_000;
    this.#token = token;
    return token;
  }
}
