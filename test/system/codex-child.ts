// Run by codex-env.test.ts in a child process that has only the environment
// Codex gives MCP servers. Tries the real keychain and the real sign-in
// window (against the local page whose address is the first argument), and
// prints one JSON line: "ok", or the message SuperKeep would show.
import { captureCookie, findBrowsers } from '../../src/auth/browser-login.ts';
import { osKeychainFor } from '../../src/auth/keychain.ts';
import { noWindowReason } from '../../src/cli/sign-in.ts';

const url = process.argv[2]!;
const out: { keychain?: string; window?: string } = {};

try {
  const store = osKeychainFor('superkeep-mcp-system-test');
  const account = `codex-env-${process.pid}`;
  store.set(account, 'value');
  const read = store.get(account);
  out.keychain = store.delete(account) && read === 'value' ? 'ok' : `read back ${JSON.stringify(read)}`;
} catch (err) {
  out.keychain = (err as Error).message;
}

const noWindow = noWindowReason();
const browser = findBrowsers()[0];
if (noWindow) out.window = noWindow;
else if (!browser) out.window = 'no Chromium browser found';
else {
  const result = await captureCookie({ browser, url, cookie: 'oauth_token', valuePrefix: 'oauth2_4/', timeoutMs: 60_000 });
  out.window = result.value === 'oauth2_4/system-test-value' ? 'ok' : result.steps.join('; ');
}

console.log(JSON.stringify(out));
