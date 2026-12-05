// The real sign-in window, minus Google: every Chromium browser found here
// opens a local page that sets a cookie shaped like Google's sign-in cookie,
// and the cookie must come out of the browser's network log. Then the window
// must be closed and its temporary profile deleted.
// Not part of `npm test` (it opens windows); run with `npm run test:system`.
import { readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureCookie, findBrowsers } from '../../src/auth/browser-login.ts';

let server: Server;
let url: string;
beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'oauth_token=oauth2_4/system-test-value; Path=/; HttpOnly' });
    res.end('<!doctype html><title>SuperKeep system test</title><p>SuperKeep system test page.</p>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const leftovers = async () => (await readdir(tmpdir())).filter((f) => f.startsWith('superkeep-login-'));

describe(`sign-in window (${process.platform})`, () => {
  const browsers = findBrowsers();

  it('finds a Chromium browser', () => {
    expect(browsers.map((b) => b.name)).not.toEqual([]);
  });

  for (const browser of browsers.slice(0, 3)) {
    it(`${browser.name}: reads the cookie from the network log, closes the window and deletes the profile`, async () => {
      const before = await leftovers();
      const result = await captureCookie({ browser, url, cookie: 'oauth_token', valuePrefix: 'oauth2_4/', timeoutMs: 60_000 });
      expect(result.steps.join('; ')).not.toContain('could not delete');
      expect(result.value, result.steps.join('; ')).toBe('oauth2_4/system-test-value');
      expect(await leftovers()).toEqual(before);
    }, 90_000);
  }
});
