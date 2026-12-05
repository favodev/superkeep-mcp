// The master-token provider: access tokens, and picking up a newer sign-in.
import { describe, expect, it } from 'vitest';
import type { AuthFields, AuthPoster } from '../../src/auth/google-auth.ts';
import type { StoredCredential } from '../../src/auth/keychain.ts';
import { AuthError, MasterTokenProvider } from '../../src/auth/provider.ts';
import { errorResult } from '../../src/mcp/results.ts';
import { KeepHttpError } from '../../src/protocol/http.ts';
import { needsSignIn } from '../../src/services/errors.ts';

const cred = (masterToken: string): StoredCredential => ({ email: 'me@example.com', masterToken, androidId: '0123456789abcdef', createdAt: '2026-12-04T00:00:00Z' });

/** Google's auth endpoint that only accepts these master tokens. */
function google(...valid: string[]) {
  const tried: string[] = [];
  const post: AuthPoster = async (form) => {
    const token = String(form.EncryptedPasswd);
    tried.push(token);
    const refused: AuthFields = { Error: 'BadAuthentication' };
    if (!valid.includes(token)) return { status: 403, fields: refused };
    return { status: 200, fields: { Auth: `access-for-${token}`, Expiry: String(Math.floor(Date.now() / 1000) + 3600) } };
  };
  return { post, tried };
}

describe('MasterTokenProvider', () => {
  it('switches to a newer stored sign-in when Google refuses the old one, without a restart', async () => {
    const g = google('new-master');
    let stored = cred('old-master');
    const provider = new MasterTokenProvider(cred('old-master'), { post: g.post, reload: () => stored });

    await expect(provider.accessToken()).rejects.toMatchObject({ name: 'AuthError', code: 'BadAuthentication', needsSignIn: true });
    expect(g.tried).toEqual(['old-master']); // the same token was stored: no second try

    stored = cred('new-master'); // keep_login or `superkeep-mcp login` saved a new one
    expect(await provider.accessToken()).toBe('access-for-new-master');
    expect(g.tried).toEqual(['old-master', 'old-master', 'new-master']);
    expect(await provider.accessToken()).toBe('access-for-new-master'); // cached
    expect(g.tried).toHaveLength(3);
  });

  it('fails as before when nothing newer is stored', async () => {
    const g = google();
    const provider = new MasterTokenProvider(cred('old-master'), { post: g.post, reload: () => null });
    await expect(provider.accessToken()).rejects.toBeInstanceOf(AuthError);
    expect(g.tried).toEqual(['old-master']);
  });
});

describe('sign-in failures', () => {
  it('tells a revoked sign-in apart from an outage or an administrator block', () => {
    expect(needsSignIn(new AuthError('revoked', 'BadAuthentication'))).toBe(true);
    expect(needsSignIn(new AuthError('browser', 'NeedsBrowser'))).toBe(true);
    expect(needsSignIn(new KeepHttpError('refused', 401))).toBe(true);
    expect(needsSignIn(new AuthError('off', 'ServiceDisabled'))).toBe(false);
    expect(needsSignIn(new AuthError('down', 'HTTP 503'))).toBe(false);
    expect(needsSignIn(new KeepHttpError('down', 503))).toBe(false);
    expect(needsSignIn(new Error('network down'))).toBe(false);
  });

  it('points the model to keep_login only when signing in again can help', () => {
    const text = (r: ReturnType<typeof errorResult>) => (r.content[0] as { text: string }).text;
    expect(text(errorResult(new AuthError('Google rejected the credential (BadAuthentication).', 'BadAuthentication')))).toMatch(/^auth: .*Call keep_login, without an email, to sign in again/);
    expect(text(errorResult(new KeepHttpError('refused', 401)))).toMatch(/^auth: .*Call keep_login/);
    expect(text(errorResult(new AuthError('Google Keep is disabled for this account (ServiceDisabled).', 'ServiceDisabled')))).not.toContain('keep_login');
    expect(text(errorResult(new AuthError('Google auth error: Unknown.', 'HTTP 503')))).toMatch(/^keep_unavailable: Google's sign-in service answered 503/);
  });
});
