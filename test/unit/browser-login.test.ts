import { describe, expect, it } from 'vitest';
import { cookieFromNetLog } from '../../src/auth/browser-login.ts';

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
