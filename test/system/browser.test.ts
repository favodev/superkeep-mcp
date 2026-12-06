// The real sign-in window, minus Google: every Chromium browser found here
// opens a local page that sets a cookie shaped like Google's sign-in cookie,
// and the cookie must come out of the browser's network log. Then the window
// must be closed and its temporary profile deleted, also when the process
// that opened it exits or is killed while the window is open.
// Not part of `npm test` (it opens windows); run with `npm run test:system`.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureCookie, findBrowsers, sweepStaleLogins } from '../../src/auth/browser-login.ts';

let server: Server;
let url: string;
beforeAll(async () => {
  server = createServer((req, res) => {
    // Only the page itself sets the cookie. /waiting (and the icon the browser
    // asks for by itself) never does: a sign-in the user has not finished.
    const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' };
    if (req.url === '/') headers['set-cookie'] = 'oauth_token=oauth2_4/system-test-value; Path=/; HttpOnly';
    res.writeHead(200, headers);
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

describe(`a sign-in cut short (${process.platform})`, () => {
  const child = fileURLToPath(new URL('./login-child.ts', import.meta.url));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const until = async (done: () => boolean | Promise<boolean>, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await done()) return true;
    return done();
  };
  const exited = (p: ChildProcess) => new Promise((r) => (p.exitCode !== null || p.signalCode !== null ? r(undefined) : p.once('exit', r)));

  /** Starts the child and waits until its browser window is up. Returns the child and its folder. */
  async function signingIn() {
    const before = new Set(await leftovers());
    const p = spawn(process.execPath, ['--no-warnings', child, `${url}waiting`], { stdio: ['pipe', 'inherit', 'inherit'] });
    let folder: string | undefined;
    await until(async () => {
      folder = (await leftovers()).find((f) => !before.has(f) && existsSync(join(tmpdir(), f, 'owner.pid')) && existsSync(join(tmpdir(), f, 'profile')));
      return !!folder || p.exitCode !== null;
    }, 60_000);
    // A moment more, so the browser is writing its profile like in a real sign-in.
    await sleep(3000);
    return { p, folder };
  }

  it('leaves no folder behind when the process exits with the window open', async () => {
    const { p, folder } = await signingIn();
    expect(folder, 'the sign-in window opened').toBeTruthy();
    p.stdin!.write('exit\n');
    await exited(p);
    expect(existsSync(join(tmpdir(), folder!))).toBe(false);
  }, 120_000);

  it('deletes the folder at the next start when the process was killed', async () => {
    const { p, folder } = await signingIn();
    expect(folder, 'the sign-in window opened').toBeTruthy();
    p.kill('SIGKILL');
    await exited(p);
    // Nothing of the process ran: the folder, with the session it may hold, is still there.
    expect(existsSync(join(tmpdir(), folder!))).toBe(true);
    // Windows ends the browser together with the process; elsewhere its window stays until someone closes it.
    if (process.platform !== 'win32') spawnSync('pkill', ['-f', folder!], { stdio: 'ignore' });
    const gone = await until(async () => {
      await sweepStaleLogins();
      return !existsSync(join(tmpdir(), folder!));
    }, 20_000);
    expect(gone).toBe(true);
  }, 120_000);
});
