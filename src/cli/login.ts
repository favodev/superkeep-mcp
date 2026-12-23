// `superkeep-mcp login`: the user signs in on Google's own page, in a browser
// window with a temporary profile, and SuperKeep picks the one sign-in cookie
// it needs out of that window's network log (auth/browser-login.ts). Without a Chromium
// browser, or with --manual, the user copies the cookie from their browser and
// pastes it here. The cookie is exchanged once for a master token that goes
// straight to the OS keychain (sign-in.ts). SuperKeep never sees the password,
// and never prints a token.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { captureCookie, findBrowsers, type BrowserInfo, type CaptureResult } from '../auth/browser-login.ts';
import type { AuthPoster } from '../auth/google-auth.ts';
import { assertKeychain, osKeychain, type SecretStore } from '../auth/keychain.ts';
import { defaultPolicy } from '../safety/policy.ts';
import { openAccount } from './runtime.ts';
import { CAPTURE_FAILED, EMAIL_RE, LOGIN_URL, saveSignIn, signInWindow, type Capture } from './sign-in.ts';

export { LOGIN_URL };

export function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The URL is printed too.
  }
}

/** Reads a line without echoing it. Pasted text arrives in chunks; bracketed-paste markers are dropped. */
export async function readSecret(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout): Promise<string> {
  output.write(prompt);
  if (!input.isTTY) {
    const rl = createInterface({ input, terminal: false });
    for await (const line of rl) {
      rl.close();
      return line.trim();
    }
    return '';
  }
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (err?: Error) => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      output.write('\n');
      if (err) reject(err);
      else resolve(value.replace(/\x1b\[20[01]~/g, '').replace(/\s+/g, ''));
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003') return finish(new Error('Cancelled.'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
      output.write(`\r${prompt}[${value.length} characters]`);
    };
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

export interface LoginOptions {
  email?: string | undefined;
  /** false: open no browser at all (the user copies the cookie by hand). */
  browser?: boolean | undefined;
  /** Copy the cookie by hand instead of using the temporary browser window. */
  manual?: boolean | undefined;
  browsers?: BrowserInfo[];
  capture?: Capture;
  store?: SecretStore;
  post?: AuthPoster;
  log?: (line: string) => void;
  ask?: (prompt: string) => Promise<string>;
  askSecret?: (prompt: string) => Promise<string>;
}

export async function login(opts: LoginOptions = {}): Promise<number> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const store = opts.store ?? osKeychain;
  // Before asking anything: with nowhere to keep the token, signing in would be for nothing.
  assertKeychain(store);
  const ask =
    opts.ask ??
    (async (prompt: string) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(prompt);
      rl.close();
      return answer.trim();
    });
  const askSecret = opts.askSecret ?? ((prompt: string) => readSecret(prompt));

  let email = opts.email?.trim() ?? '';
  while (!EMAIL_RE.test(email)) email = await ask('Google account (email): ');
  email = email.toLowerCase();

  const browsers = opts.browsers ?? findBrowsers();
  const automatic = !opts.manual && opts.browser !== false && browsers.length > 0;
  log('');
  log("SuperKeep never sees your password: you sign in on Google's own page.");
  if (!opts.manual && !browsers.length) log('No Chrome, Edge or Brave found, so the sign-in cookie has to be copied by hand.');
  const cookie = automatic
    ? await windowCookie(browsers[0]!, email, opts.capture ?? captureCookie, log)
    : await pasteCookie(email, opts.browser !== false, askSecret, log);
  if (!cookie) return 1;

  const problem = await saveSignIn(email, cookie, store, opts.post);
  if (problem) {
    log(`Google did not accept the cookie: ${problem}`);
    log(automatic ? 'Run `superkeep-mcp login` again.' : 'Each cookie works once. Sign in again in a new private window and copy the new value.');
    return 1;
  }
  log('Signed in. The token is in your system keychain.');

  // Check it end to end: access token, full sync, encrypted cache.
  try {
    const rt = await openAccount(email, defaultPolicy(), store);
    if (!rt) throw new Error('the keychain did not return the credential just saved');
    log('Reading your notes for the first time…');
    const access = await rt.svc.checkAccess();
    if (!access.ok) throw new Error(access.message);
    await rt.svc.flush();
    const t = rt.svc.overview().totals;
    log(`Ready: ${t.notes} notes, ${t.lists} lists, ${t.archived} archived, ${rt.svc.labels().length} labels.`);
  } catch (err) {
    log(`Signed in, but the first sync failed: ${(err as Error).message}`);
    log('Run `superkeep-mcp doctor` to find out why.');
    return 1;
  }
  log('');
  log('Add SuperKeep to your MCP client, for example:');
  log('  claude mcp add --scope user superkeep -- npx -y superkeep-mcp');
  return 0;
}

/** Sign-in in a temporary browser window. Returns the cookie, or undefined after saying why not. */
async function windowCookie(browser: BrowserInfo, email: string, capture: Capture, log: (line: string) => void): Promise<string | undefined> {
  log(`A ${browser.name} window opens with a new, temporary profile. Your usual browser, its accounts and its extensions are not touched.`);
  log(`Sign in as ${email} and accept. The window closes by itself when it is done.`);
  log('(Ctrl+C cancels.)');
  log('');
  // Ctrl+C must not leave the window, or the signed-in temporary profile, behind.
  const stop = new AbortController();
  const onInterrupt = () => stop.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const s of signals) process.once(s, onInterrupt);
  let result: CaptureResult;
  try {
    result = await signInWindow(browser, stop.signal, capture);
  } finally {
    for (const s of signals) process.off(s, onInterrupt);
  }
  if (process.env.SUPERKEEP_DEBUG) log(`Steps: ${result.steps.join('; ')}`);
  if (result.value) return result.value;
  const reason = result.reason ?? 'closed';
  log(CAPTURE_FAILED[reason] + (reason === 'closed' || reason === 'timeout' ? ' Run `superkeep-mcp login` again.' : ''));
  if (reason !== 'cancelled') log('You can also copy the cookie by hand: superkeep-mcp login --manual');
  return undefined;
}

/** The manual way: the user copies the cookie from their own browser and pastes it. */
async function pasteCookie(email: string, open: boolean, askSecret: (prompt: string) => Promise<string>, log: (line: string) => void): Promise<string | undefined> {
  log('Copy one sign-in cookie from your browser and paste it here.');
  log('It is exchanged once for a token kept in your system keychain.');
  log('');
  log(`1. Open ${LOGIN_URL}`);
  log('   (a private/incognito window is best if you use several Google accounts)');
  log(`2. Sign in as ${email} and accept. The page may keep loading afterwards: that is fine.`);
  log('3. Press F12 to open the developer tools:');
  log('   Chrome / Edge: Application > Cookies > https://accounts.google.com');
  log('   Firefox:       Storage > Cookies > https://accounts.google.com');
  log('   Copy the Value of the cookie named oauth_token (it starts with oauth2_4/).');
  log('4. Paste it below. It is hidden while you paste, and it works only once.');
  log('');
  if (open) openBrowser(LOGIN_URL);
  const cookie = await askSecret('oauth_token: ');
  if (!cookie) {
    log('Nothing was pasted. Run `superkeep-mcp login --manual` again when you have the cookie.');
    return undefined;
  }
  if (!cookie.startsWith('oauth2_4/')) {
    log('That does not look like the oauth_token cookie (it should start with oauth2_4/). Copy the Value column, not the name.');
    return undefined;
  }
  return cookie;
}
