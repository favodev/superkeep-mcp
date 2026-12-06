// Run by browser.test.ts in a child process: opens the real sign-in window on
// a local page that never sets the cookie (its address is the first
// argument), so the window stays open until this process ends. A line on
// stdin makes it exit the ordinary way; the test may also kill it outright.
import { captureCookie, findBrowsers } from '../../src/auth/browser-login.ts';

const browser = findBrowsers()[0];
if (!browser) {
  console.log('no Chromium browser found');
  process.exit(2);
}
process.stdin.once('data', () => process.exit(0));
// Not expected to end by itself: if it does, the test output says why.
void captureCookie({ browser, url: process.argv[2]!, cookie: 'oauth_token', valuePrefix: 'oauth2_4/', timeoutMs: 120_000 }).then((r) => console.log(`sign-in window ended by itself: ${r.steps.join('; ')}`));
