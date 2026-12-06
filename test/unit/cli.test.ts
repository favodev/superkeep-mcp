import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KeychainError, memorySecretStore, osKeychainFor } from '../../src/auth/keychain.ts';
import { addAccount, pickAccount, readAccounts, removeAccount } from '../../src/cli/accounts.ts';
import { ConfigError, parseServe } from '../../src/cli/config.ts';
import { login } from '../../src/cli/login.ts';
import { browserSignIn } from '../../src/cli/sign-in.ts';
import { LoginFlow } from '../../src/mcp/login.ts';

describe('serve options', () => {
  it('uses the defaults: 6 toolsets, no sharing, no danger, confirmation at 10', () => {
    const c = parseServe([], {});
    expect(c.policy.toolsets).toEqual(['core', 'write', 'lists', 'labels', 'history', 'export']);
    expect(c.policy.readOnly).toBe(false);
    expect(c.policy.confirm).toEqual({ notes: 10, itemsRemoved: 10, itemsChecked: 25 });
    expect(c.tools).toBeUndefined();
  });

  it('reads flags, with commas or repeated, and lets flags win over env', () => {
    const c = parseServe(
      ['--read-only', '--enable', 'danger', '--protect-label', 'importante,familia', '--hide-label', 'privado', '--hide-label', 'diario', '--confirm-threshold', '5', '--account', 'Me@Example.com'],
      { SUPERKEEP_ACCOUNT: 'other@example.com', SUPERKEEP_HIDE_LABELS: 'ignored' },
    );
    expect(c.policy.readOnly).toBe(true);
    expect(c.policy.toolsets).toContain('danger');
    expect(c.policy.protectLabels).toEqual(['importante', 'familia']);
    expect(c.policy.hideLabels).toEqual(['privado', 'diario']);
    expect(c.policy.confirm).toEqual({ notes: 5, itemsRemoved: 5, itemsChecked: 25 });
    expect(c.account).toBe('Me@Example.com');
  });

  it('turns sharing and permanent deletion on from the .mcpb checkboxes', () => {
    expect(parseServe([], { SUPERKEEP_SHARING: 'true' }).policy.toolsets).toContain('sharing');
    expect(parseServe([], { SUPERKEEP_SHARING: 'false', SUPERKEEP_DANGER: 'false' }).policy.toolsets).not.toEqual(expect.arrayContaining(['sharing']));
    expect(parseServe(['--enable', 'sharing,danger'], {}).policy.toolsets).toEqual(expect.arrayContaining(['sharing', 'danger']));
  });

  it('reads the SUPERKEEP_* environment (the .mcpb manifest uses it)', () => {
    const c = parseServe([], { SUPERKEEP_READ_ONLY: 'true', SUPERKEEP_TOOLS: 'keep_search, keep_get', SUPERKEEP_SCOPE_LABEL: 'agente', SUPERKEEP_FOREIGN_NOTES: 'hide', SUPERKEEP_MAX_BATCH: '20' });
    expect(c.policy.readOnly).toBe(true);
    expect(c.tools).toEqual(['keep_search', 'keep_get']);
    expect(c.policy.scopeLabel).toBe('agente');
    expect(c.policy.foreignNotes).toBe('hide');
    expect(c.policy.maxBatch).toBe(20);
  });

  it('accepts the .mcpb booleans and empty strings for unset fields', () => {
    const c = parseServe([], {
      SUPERKEEP_ACCOUNT: '',
      SUPERKEEP_READ_ONLY: 'false',
      SUPERKEEP_DANGER: 'true',
      SUPERKEEP_PROTECT_LABELS: '',
      SUPERKEEP_SCOPE_LABEL: '',
      SUPERKEEP_HIDE_SHARED: 'true',
      SUPERKEEP_CONFIRM_THRESHOLD: '',
    });
    expect(c.account).toBeUndefined();
    expect(c.policy.readOnly).toBe(false);
    expect(c.policy.toolsets).toContain('danger');
    expect(c.policy.protectLabels).toEqual([]);
    expect(c.policy.scopeLabel).toBeUndefined();
    expect(c.policy.foreignNotes).toBe('hide');
    expect(c.policy.confirm.notes).toBe(10);
  });

  it('reads the people the user trusts and strict confirmation, from flags or the environment', () => {
    const flags = parseServe(['--trust-people', 'Ana@Example.com, beto@example.com', '--strict-confirm'], { SUPERKEEP_TRUSTED_PEOPLE: 'ignored@example.com' });
    expect(flags.policy.trustedPeople).toEqual(['ana@example.com', 'beto@example.com']);
    expect(flags.policy.strictConfirm).toBe(true);
    const env = parseServe([], { SUPERKEEP_TRUSTED_PEOPLE: 'ana@example.com', SUPERKEEP_STRICT_CONFIRM: 'true' });
    expect(env.policy.trustedPeople).toEqual(['ana@example.com']);
    expect(env.policy.strictConfirm).toBe(true);
    const unset = parseServe([], { SUPERKEEP_TRUSTED_PEOPLE: '', SUPERKEEP_STRICT_CONFIRM: 'false' });
    expect(unset.policy.trustedPeople).toEqual([]);
    expect(unset.policy.strictConfirm).toBe(false);
    expect(() => parseServe(['--trust-people', 'ana'], {})).toThrow(/email addresses/);
  });

  it('rejects unknown toolsets, tools, flags and bad numbers with a clear message', () => {
    expect(() => parseServe(['--enable', 'nuke'], {})).toThrow(/Unknown toolset nuke/);
    expect(() => parseServe(['--tools', 'keep_nuke'], {})).toThrow(ConfigError);
    expect(() => parseServe(['--bogus'], {})).toThrow(ConfigError);
    expect(() => parseServe(['--max-batch', '0'], {})).toThrow(/1 to 500/);
    expect(() => parseServe(['--foreign-notes', 'delete'], {})).toThrow(/mark/);
  });
});

describe('accounts file and login', () => {
  let root: string;
  let before: string | undefined;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'superkeep-cli-'));
    before = process.env.SUPERKEEP_HOME;
    process.env.SUPERKEEP_HOME = root;
  });
  afterEach(async () => {
    if (before === undefined) delete process.env.SUPERKEEP_HOME;
    else process.env.SUPERKEEP_HOME = before;
    await rm(root, { recursive: true, force: true });
  });

  it('remembers accounts and picks the default', async () => {
    expect(await pickAccount(undefined, root)).toBeUndefined();
    await addAccount('A@example.com', root);
    await addAccount('b@example.com', root);
    expect(await pickAccount(undefined, root)).toBe('b@example.com');
    await removeAccount('b@example.com', root);
    expect(await readAccounts(root)).toEqual({ default: 'a@example.com', accounts: ['a@example.com'] });
  });

  it('refuses a pasted value that is not the oauth_token cookie, without calling Google', async () => {
    let posted = 0;
    const lines: string[] = [];
    const code = await login({
      email: 'me@example.com',
      browser: false,
      store: memorySecretStore(),
      post: async () => (posted++, { status: 200, fields: {} }),
      log: (l) => lines.push(l),
      askSecret: async () => 'oauth_token',
    });
    expect(code).toBe(1);
    expect(posted).toBe(0);
    expect(lines.join('\n')).toContain('oauth2_4/');
  });

  it('explains a rejected cookie and stores nothing', async () => {
    const store = memorySecretStore();
    const lines: string[] = [];
    const code = await login({
      email: 'me@example.com',
      browser: false,
      store,
      post: async () => ({ status: 403, fields: { Error: 'BadAuthentication' } }),
      log: (l) => lines.push(l),
      askSecret: async () => 'oauth2_4/abc',
    });
    expect(code).toBe(1);
    expect(store.get('me@example.com')).toBeNull();
    expect(lines.join('\n')).toMatch(/BadAuthentication[\s\S]*works once/);
    expect(lines.join('\n')).not.toContain('oauth2_4/abc');
  });

  const chrome = { name: 'Chrome', exe: 'chrome' };
  // A computer with a screen, whatever the one running the tests has (CI on Linux has none).
  const screen = { env: { DISPLAY: ':0' } };

  it('signs in through the temporary browser window and exchanges the cookie it read', async () => {
    const forms: Record<string, unknown>[] = [];
    const lines: string[] = [];
    let asked: Record<string, unknown> | undefined;
    const sigint = process.listenerCount('SIGINT');
    const code = await login({
      email: 'me@example.com',
      store: memorySecretStore(),
      browsers: [chrome],
      capture: async (opts) => {
        asked = { url: opts.url, cookie: opts.cookie, prefix: opts.valuePrefix, browser: opts.browser.name, cancellable: opts.signal instanceof AbortSignal };
        expect(process.listenerCount('SIGINT')).toBe(sigint + 1);
        return { value: 'oauth2_4/from-window', steps: [] };
      },
      post: async (form) => (forms.push(form), { status: 403, fields: { Error: 'BadAuthentication' } }),
      log: (l) => lines.push(l),
      askSecret: async () => {
        throw new Error('must not ask for a pasted cookie');
      },
    });
    expect(asked).toEqual({ url: 'https://accounts.google.com/EmbeddedSetup', cookie: 'oauth_token', prefix: 'oauth2_4/', browser: 'Chrome', cancellable: true });
    expect(process.listenerCount('SIGINT')).toBe(sigint);
    expect(forms[0]?.Token).toBe('oauth2_4/from-window');
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('closes by itself');
    expect(lines.join('\n')).toContain('Run `superkeep-mcp login` again.');
    expect(lines.join('\n')).not.toContain('oauth2_4/from-window');
  });

  it('explains a window closed too early and points to the manual way, without calling Google', async () => {
    let posted = 0;
    const lines: string[] = [];
    const code = await login({
      email: 'me@example.com',
      store: memorySecretStore(),
      browsers: [chrome],
      capture: async () => ({ value: undefined, reason: 'closed', steps: [] }),
      post: async () => (posted++, { status: 200, fields: {} }),
      log: (l) => lines.push(l),
    });
    expect(code).toBe(1);
    expect(posted).toBe(0);
    expect(lines.join('\n')).toMatch(/closed before the sign-in finished[\s\S]*login --manual/);
  });

  it('signs in without a terminal (keep_login): keeps the token and remembers the account', async () => {
    const store = memorySecretStore();
    const forms: Record<string, unknown>[] = [];
    const out = await browserSignIn('me@example.com', undefined, {
      ...screen,
      browsers: [chrome],
      store,
      capture: async () => ({ value: 'oauth2_4/from-window', steps: [] }),
      post: async (form) => (forms.push(form), { status: 200, fields: { Token: 'aas_et/master' } }),
    });
    expect(out).toEqual({ ok: true, email: 'me@example.com' });
    expect(forms[0]?.Token).toBe('oauth2_4/from-window');
    expect(store.get('me@example.com')).not.toBeNull();
    expect((await readAccounts(root)).accounts).toEqual(['me@example.com']);
  });

  it('says why a sign-in without a terminal failed, and stores nothing', async () => {
    const store = memorySecretStore();
    const noBrowser = await browserSignIn('me@example.com', undefined, { ...screen, browsers: [], store });
    expect(noBrowser).toMatchObject({ ok: false, message: expect.stringContaining('No Chrome, Edge or Brave') });
    const closed = await browserSignIn('me@example.com', undefined, { ...screen, browsers: [chrome], store, capture: async () => ({ value: undefined, reason: 'closed', steps: [] }) });
    expect(closed).toMatchObject({ ok: false, message: expect.stringContaining('closed before the sign-in finished') });
    const rejected = await browserSignIn('me@example.com', undefined, {
      ...screen,
      browsers: [chrome],
      store,
      capture: async () => ({ value: 'oauth2_4/x', steps: [] }),
      post: async () => ({ status: 403, fields: { Error: 'BadAuthentication' } }),
    });
    expect(rejected).toMatchObject({ ok: false, message: expect.stringContaining('BadAuthentication') });
    expect(store.get('me@example.com')).toBeNull();
  });

  it('opens no window when there is no keychain to keep the token in', async () => {
    const broken = osKeychainFor('superkeep-test', () => {
      throw new Error('The name org.freedesktop.secrets was not provided by any .service files');
    });
    let captured = false;
    const out = await browserSignIn('me@example.com', undefined, {
      browsers: [chrome],
      store: broken,
      capture: async () => ((captured = true), { value: 'oauth2_4/x', steps: [] }),
    });
    expect(captured).toBe(false);
    expect(out).toMatchObject({ ok: false, retry: false, message: expect.stringContaining('org.freedesktop.secrets') });

    let asked = false;
    await expect(login({ store: broken, ask: async () => ((asked = true), 'me@example.com') })).rejects.toBeInstanceOf(KeychainError);
    expect(asked).toBe(false);
  });

  it('on Linux with no screen, opens no window and says which variables to pass', async () => {
    // The window "opens" and is closed at once: enough to see whether it was tried.
    let captured = false;
    const opened = async () => ((captured = true), { value: undefined, steps: [], reason: 'closed' as const });
    const deps = { browsers: [chrome], store: memorySecretStore(), capture: opened, platform: 'linux' as const };

    // How Codex starts a server on Linux: HOME and PATH, no display.
    const out = await browserSignIn('me@example.com', undefined, { ...deps, env: { HOME: '/home/me', PATH: '/usr/bin' } });
    expect(captured).toBe(false);
    expect(out).toMatchObject({ ok: false, retry: false });
    const message = out.ok ? '' : out.message;
    expect(message).toContain('without DISPLAY or WAYLAND_DISPLAY');
    expect(message).toContain('env_vars = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]');
    expect(message).toContain('[mcp_servers.superkeep]');
    expect(message).toContain('npx superkeep-mcp login');

    // With the variables passed, or on another OS, the window opens.
    for (const more of [{ platform: 'linux' as const, env: { DISPLAY: ':0' } }, { platform: 'linux' as const, env: { WAYLAND_DISPLAY: 'wayland-0' } }, { platform: 'win32' as const, env: {} }]) {
      captured = false;
      await browserSignIn('me@example.com', undefined, { ...deps, ...more });
      expect(captured, JSON.stringify(more)).toBe(true);
    }
  });

  it('closes a sign-in window that is still open when the server stops', async () => {
    const flow = new LoginFlow();
    let aborted = false;
    flow.start('me@example.com', (_email, signal) => new Promise((resolve) => signal.addEventListener('abort', () => ((aborted = true), resolve({ ok: false, message: 'Cancelled.' })))));
    expect(await flow.wait(10)).toBeUndefined();
    await flow.cancel();
    expect(aborted).toBe(true);
    expect(flow.email).toBeUndefined();
  });

  it('falls back to pasting the cookie when there is no Chromium browser', async () => {
    const lines: string[] = [];
    let pasted = false;
    await login({
      email: 'me@example.com',
      store: memorySecretStore(),
      browsers: [],
      browser: false,
      post: async () => ({ status: 403, fields: { Error: 'BadAuthentication' } }),
      log: (l) => lines.push(l),
      askSecret: async () => ((pasted = true), 'oauth2_4/abc'),
    });
    expect(pasted).toBe(true);
    expect(lines.join('\n')).toContain('No Chrome, Edge or Brave found');
  });
});
