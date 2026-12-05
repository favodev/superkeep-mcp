import { describe, expect, it } from 'vitest';
import { KeepHttpError, Transport } from '../../src/protocol/http.ts';

function fakeFetch(statuses: (number | Error)[], headers: Record<string, string> = {}) {
  const calls: string[] = [];
  const fn = (async (url: string) => {
    calls.push(url);
    const s = statuses.shift() ?? 200;
    if (s instanceof Error) throw s;
    return new Response(s === 200 ? 'ok' : 'err', { status: s, headers });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe('Transport', () => {
  it('retries 429 and 5xx with backoff, then succeeds', async () => {
    const { fn, calls } = fakeFetch([429, 503, 200]);
    const sleeps: number[] = [];
    const t = new Transport({ userAgent: 'test', fetch: fn, sleep: async (ms) => void sleeps.push(ms), random: () => 0 });
    const res = await t.request('https://x');
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
  });

  it('honours Retry-After', async () => {
    const { fn } = fakeFetch([429, 200], { 'retry-after': '7' });
    const sleeps: number[] = [];
    const t = new Transport({ userAgent: 'test', fetch: fn, sleep: async (ms) => void sleeps.push(ms) });
    await t.request('https://x');
    expect(sleeps).toEqual([7000]);
  });

  it('gives up after maxAttempts and returns the last response', async () => {
    const { fn, calls } = fakeFetch([429, 429, 429, 429, 429]);
    const t = new Transport({ userAgent: 'test', fetch: fn, sleep: async () => {}, maxAttempts: 4 });
    const res = await t.request('https://x');
    expect(res.status).toBe(429);
    expect(calls).toHaveLength(4);
  });

  it('throws KeepHttpError after repeated network errors', async () => {
    const { fn } = fakeFetch([new Error('ECONNRESET'), new Error('ECONNRESET')]);
    const t = new Transport({ userAgent: 'test', fetch: fn, sleep: async () => {}, maxAttempts: 2 });
    await expect(t.request('https://x')).rejects.toBeInstanceOf(KeepHttpError);
  });

  it('rate limits beyond the burst', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const { fn } = fakeFetch([]);
    const t = new Transport({
      userAgent: 'test',
      fetch: fn,
      requestsPerMinute: 60,
      burst: 2,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await t.request('https://x');
    await t.request('https://x');
    await t.request('https://x');
    expect(sleeps).toEqual([1000]);
  });
});
