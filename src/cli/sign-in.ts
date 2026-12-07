// Signing in, shared by `superkeep-mcp login` and the keep_login tool. The
// user signs in on Google's own page; the one-time cookie it sets is exchanged
// once for a master token that goes straight to the OS keychain. Nothing here
// prints or returns a secret.
import { captureCookie, findBrowsers, type BrowserInfo, type CaptureOptions, type CaptureResult } from '../auth/browser-login.ts';
import { describeAuthError, exchangeToken, postAuth, type AuthPoster } from '../auth/google-auth.ts';
import { assertKeychain, KeychainError, loadCredential, osKeychain, saveCredential, type SecretStore } from '../auth/keychain.ts';
import { hasDisplay, passSessionVars } from '../auth/session-env.ts';
import { EMAIL_RE, type SignInOutcome } from '../mcp/login.ts';
import { newAndroidId } from '../protocol/ids.ts';
import { addAccount } from './accounts.ts';

export { EMAIL_RE };
export const LOGIN_URL = 'https://accounts.google.com/EmbeddedSetup';

export type Capture = (opts: CaptureOptions) => Promise<CaptureResult>;

export const CAPTURE_FAILED: Record<NonNullable<CaptureResult['reason']>, string> = {
  closed: 'The window was closed before the sign-in finished.',
  cancelled: 'Cancelled. Nothing was saved.',
  timeout: 'Nothing happened for 10 minutes.',
  browser_failed: 'The browser did not start.',
};

/** Opens Google's sign-in page in a temporary browser window and waits for the sign-in cookie. */
export function signInWindow(browser: BrowserInfo, signal?: AbortSignal, capture: Capture = captureCookie): Promise<CaptureResult> {
  return capture({ browser, url: LOGIN_URL, cookie: 'oauth_token', valuePrefix: 'oauth2_4/', signal });
}

/** Exchanges the cookie for a master token, keeps it and remembers the account. Returns what went wrong, if anything. */
export async function saveSignIn(email: string, cookie: string, store: SecretStore = osKeychain, post: AuthPoster = postAuth): Promise<string | undefined> {
  const androidId = loadCredential(store, email)?.androidId ?? newAndroidId();
  const exchanged = await exchangeToken(email, cookie, androidId, post);
  const masterToken = exchanged.fields.Token;
  if (!masterToken) return describeAuthError(exchanged.fields);
  saveCredential(store, { email, masterToken, androidId, createdAt: new Date().toISOString() });
  await addAccount(email);
  return undefined;
}

export interface BrowserSignInDeps {
  browsers?: BrowserInfo[];
  capture?: Capture;
  store?: SecretStore;
  post?: AuthPoster;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** Why a window cannot be shown here, if it cannot. */
export function noWindowReason(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (platform !== 'linux' || hasDisplay(env)) return undefined;
  return `The sign-in window cannot open: SuperKeep was started without DISPLAY or WAYLAND_DISPLAY, so it has no screen to show it on. ${passSessionVars()} Or run \`npx superkeep-mcp login\` in a terminal, then try again.`;
}

/** The whole sign-in without a terminal, for keep_login. */
export async function browserSignIn(email: string, signal?: AbortSignal, deps: BrowserSignInDeps = {}): Promise<SignInOutcome> {
  const store = deps.store ?? osKeychain;
  try {
    // Before the window: with nowhere to keep the token, signing in would be for nothing.
    assertKeychain(store);
  } catch (err) {
    if (err instanceof KeychainError) return { ok: false, retry: false, message: err.message };
    throw err;
  }
  const noWindow = noWindowReason(deps.platform, deps.env);
  if (noWindow) return { ok: false, retry: false, message: noWindow };
  const browser = (deps.browsers ?? findBrowsers())[0];
  if (!browser) return { ok: false, message: 'No Chrome, Edge or Brave was found on this computer, so the sign-in window cannot open.' };
  const result = await signInWindow(browser, signal, deps.capture);
  if (!result.value) return { ok: false, message: CAPTURE_FAILED[result.reason ?? 'closed'] };
  let problem: string | undefined;
  try {
    problem = await saveSignIn(email, result.value, store, deps.post);
  } catch (err) {
    if (err instanceof KeychainError) return { ok: false, retry: false, message: err.message };
    throw err;
  }
  if (problem) return { ok: false, message: `Google did not accept the sign-in: ${problem}` };
  return { ok: true, email };
}
