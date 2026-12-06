import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cookieFromNetLog, sweepStaleLogins } from '../../src/auth/browser-login.ts';

// Lines as Chromium writes them in a network log captured with cookies.
const setCookieH1 = String.raw`{"params":{"headers":["HTTP/1.1 200 OK","Set-Cookie: oauth_token=oauth2_4/abc-DEF_123; Path=/; HttpOnly","Content-Type: text/html"]},"type":151}`;
const setCookieH2 = String.raw`{"params":{"headers":[":status: 200","set-cookie: NID=511=x; expires=Fri, 05-Jun-2027 00:00:00 GMT","set-cookie: oauth_token=oauth2_4/second; Domain=accounts.google.com; Secure"]},"type":200}`;
const cookieHeader = String.raw`{"params":{"headers":[":method: GET","cookie: __Host-GAPS=1:x; oauth_token=oauth2_4/abc-DEF_123"]}}`;

describe('reading the sign-in cookie from the network log', () => {
  it('finds it in Set-Cookie and Cookie headers, HTTP/1.1 or HTTP/2', () => {
    expect(cookieFromNetLog(setCookieH1, 'oauth_token')).toBe('oauth2_4/abc-DEF_123');
    expect(cookieFromNetLog(cookieHeader, 'oauth_token')).toBe('oauth2_4/abc-DEF_123');
    expect(cookieFromNetLog(setCookieH1 + setCookieH2, 'oauth_token')).toBe('oauth2_4/second');
  });

  it('reads a slash written as \\/ in JSON', () => {
    expect(cookieFromNetLog(String.raw`"Set-Cookie: oauth_token=oauth2_4\/xyz; Path=\/"`, 'oauth_token')).toBe('oauth2_4/xyz');
  });

  it('ignores a value cut off at the end of what was read so far', () => {
    const partial = setCookieH1.slice(0, setCookieH1.indexOf('; Path'));
    expect(cookieFromNetLog(partial, 'oauth_token')).toBeUndefined();
  });

  it('ignores other cookies whose name ends the same, and values without the prefix', () => {
    expect(cookieFromNetLog('"set-cookie: xoauth_token=oauth2_4/nope; Path=/"', 'oauth_token')).toBeUndefined();
    expect(cookieFromNetLog('"set-cookie: oauth_token=EXPIRED; Max-Age=0"', 'oauth_token', 'oauth2_4/')).toBeUndefined();
    expect(cookieFromNetLog('"set-cookie: oauth_token=oauth2_4/yes; Path=/" "set-cookie: oauth_token=; Max-Age=0"', 'oauth_token', 'oauth2_4/')).toBe('oauth2_4/yes');
  });
});

describe('sign-in folders left behind', () => {
  it('deletes the folder of a process that is gone and keeps the one of a sign-in under way', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superkeep-sweep-'));
    try {
      // A process that has ended: its id belongs to nobody now.
      const gone = spawnSync(process.execPath, ['-e', '']).pid;
      const folder = async (name: string, owner?: number) => {
        await mkdir(join(root, name, 'Default'), { recursive: true });
        await writeFile(join(root, name, 'Default', 'Cookies'), 'a signed-in session');
        if (owner !== undefined) await writeFile(join(root, name, 'owner.pid'), String(owner));
      };
      await folder('superkeep-login-killed', gone);
      await folder('superkeep-login-running', process.pid);
      await folder('superkeep-login-unknown');
      await folder('something-else', gone);
      await writeFile(join(root, 'superkeep-login-a-file'), 'not a folder');

      expect(await sweepStaleLogins({ dir: root })).toBe(1);
      expect((await readdir(root)).sort()).toEqual(['something-else', 'superkeep-login-a-file', 'superkeep-login-running', 'superkeep-login-unknown']);

      // Older than any sign-in can last: gone too, whoever made them.
      expect(await sweepStaleLogins({ dir: root, now: Date.now() + 2 * 60 * 60_000 })).toBe(2);
      expect((await readdir(root)).sort()).toEqual(['something-else', 'superkeep-login-a-file']);
      expect(await sweepStaleLogins({ dir: join(root, 'missing') })).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
