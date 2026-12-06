// Small pieces the safety rules stand on: the scrubber for error text that
// comes from elsewhere, confirmation tokens, and reading a long text in parts.
import { describe, expect, it } from 'vitest';
import { scrubSecrets } from '../../src/auth/secrets.ts';
import { NOTE_TEXT_CAP, textWindow } from '../../src/mcp/render.ts';
import { argsHash, ConfirmationTokens, previewFingerprint } from '../../src/safety/confirm.ts';

describe('scrubSecrets', () => {
  it('takes tokens, sign-in cookies and signed links out of a text, and leaves the rest', () => {
    const text = [
      'request failed with Authorization: Bearer ya29.a0Abc-DEF_123.xyz while syncing',
      'token aas_et/AKppINabc123-_/def== was refused',
      'cookie oauth_token=oauth2_4/0AbCdEf-ghi_jkl; Path=/',
      'GET https://lh3.googleusercontent.com/keep-bbsk/AFiumC9abcDEF123=s1600?authuser=0 failed',
      'POST https://www.googleapis.com/notes/v1/changes?key=AIzaSyExample returned 500',
    ].join('\n');
    const clean = scrubSecrets(text);
    for (const secret of ['a0Abc-DEF_123', 'AKppINabc123', '0AbCdEf-ghi_jkl', 'AFiumC9abcDEF123', 'AIzaSyExample']) expect(clean).not.toContain(secret);
    expect(clean).toContain('Bearer ya29.… while syncing');
    expect(clean).toContain('token aas_et/… was refused');
    expect(clean).toContain('oauth_token=oauth2_4/…');
    expect(clean).toContain('GET https://lh3.googleusercontent.com/… failed');
    expect(clean).toContain('POST https://www.googleapis.com/… returned 500');
  });

  it('leaves ordinary messages as they are', () => {
    for (const text of ['socket hang up', 'HTTP 503 from https://example.com/path?x=1', 'getaddrinfo ENOTFOUND www.googleapis.com']) expect(scrubSecrets(text)).toBe(text);
  });
});

describe('confirmation tokens', () => {
  it('give back the preview they were issued for: once, for the same arguments, within 10 minutes', () => {
    let now = 1_000_000;
    const tokens = new ConfirmationTokens(() => now);
    const hash = argsHash('keep_update', 'Me@Example.com', { notes: ['a'], title: 'x' });
    const print = previewFingerprint('This changes 1 note.', { notes: ['a'] });

    const token = tokens.issue(hash, print);
    expect(tokens.consume(token, hash)).toBe(print);
    expect(tokens.consume(token, hash)).toBeUndefined();

    const other = tokens.issue(hash, print);
    expect(tokens.consume(other, argsHash('keep_update', 'me@example.com', { notes: ['b'], title: 'x' }))).toBeUndefined();
    expect(tokens.consume(other, hash)).toBeUndefined();

    const late = tokens.issue(hash, print);
    now += 10 * 60_000 + 1;
    expect(tokens.consume(late, hash)).toBeUndefined();
    expect(tokens.consume(undefined, hash)).toBeUndefined();
    expect(tokens.consume('ck_made_up', hash)).toBeUndefined();
  });

  it('hash the arguments whatever their key order, without the token, and per account', () => {
    const a = argsHash('keep_update', 'me@example.com', { notes: ['a'], title: 'x', confirm_token: 'ck_1' });
    expect(argsHash('keep_update', 'ME@example.com', { title: 'x', notes: ['a'] })).toBe(a);
    expect(argsHash('keep_update', 'other@example.com', { title: 'x', notes: ['a'] })).not.toBe(a);
    expect(argsHash('keep_delete_label', 'me@example.com', { title: 'x', notes: ['a'] })).not.toBe(a);
  });

  it('fingerprint the question together with its preview', () => {
    const print = previewFingerprint('This removes 2 items.', { items: ['a', 'b'] });
    expect(print).toMatch(/^[0-9a-f]{64}$/);
    expect(previewFingerprint('This removes 2 items.', { items: ['a', 'b'] })).toBe(print);
    expect(previewFingerprint('This removes 3 items.', { items: ['a', 'b'] })).not.toBe(print);
    expect(previewFingerprint('This removes 2 items.', { items: ['a', 'c'] })).not.toBe(print);
  });
});

describe('textWindow', () => {
  it('returns the whole of a text that fits', () => {
    expect(textWindow('hola', 0, 10)).toEqual({ text: 'hola', from: 0, next: undefined });
    expect(textWindow('', 0, 10)).toEqual({ text: '', from: 0, next: undefined });
  });

  it('reads a long text in parts that join back into the original', () => {
    const text = Array.from({ length: 900 }, (_, k) => `línea ${k} 📝 con acentos`).join('\n');
    expect(text.length).toBeGreaterThan(NOTE_TEXT_CAP);
    const parts: string[] = [];
    let from: number | undefined = 0;
    let rounds = 0;
    while (from !== undefined) {
      const part = textWindow(text, from, 997);
      expect(part.text.length).toBeLessThanOrEqual(997);
      parts.push(part.text);
      from = part.next;
      expect(++rounds).toBeLessThan(100);
    }
    expect(parts.join('')).toBe(text);
  });

  it('never cuts an emoji in two, at either end', () => {
    const text = 'ab📝cd';
    expect(textWindow(text, 0, 3)).toEqual({ text: 'ab', from: 0, next: 2 });
    expect(textWindow(text, 2, 2)).toEqual({ text: '📝', from: 2, next: 4 });
    // A start that lands inside the emoji backs up to its beginning.
    expect(textWindow(text, 3, 10)).toEqual({ text: '📝cd', from: 2, next: undefined });
  });

  it('stays inside the text for any start', () => {
    expect(textWindow('hola', 99, 10)).toEqual({ text: '', from: 4, next: undefined });
    expect(textWindow('hola', -5, 2)).toEqual({ text: 'ho', from: 0, next: 2 });
  });
});
