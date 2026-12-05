// HTTP transport for Keep endpoints: a token bucket (≤ 60 requests/minute by
// default, far under the ~150/min Google tolerates), bounded retries with
// exponential backoff and jitter on 429/5xx/network errors, and timeouts.
// Never loops forever: after maxAttempts it throws, saying how long to wait.

export class KeepHttpError extends Error {
  readonly status: number;
  /** Suggested wait before trying again, when the server or the backoff says so. */
  readonly retryAfterMs: number | undefined;
  readonly body: string | undefined;

  constructor(message: string, status: number, retryAfterMs?: number, body?: string) {
    super(message);
    this.name = 'KeepHttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.body = body;
  }
}

export interface TransportOptions {
  userAgent: string;
  requestsPerMinute?: number;
  burst?: number;
  maxAttempts?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const MAX_BACKOFF_MS = 30_000;

export class Transport {
  readonly userAgent: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #maxAttempts: number;
  readonly #timeoutMs: number;
  readonly #ratePerMs: number;
  readonly #burst: number;
  #tokens: number;
  #last: number;
  #queue: Promise<void> = Promise.resolve();

  constructor(opts: TransportOptions) {
    this.userAgent = opts.userAgent;
    this.#fetch = opts.fetch ?? fetch;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#now = opts.now ?? Date.now;
    this.#random = opts.random ?? Math.random;
    this.#maxAttempts = opts.maxAttempts ?? 4;
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    this.#ratePerMs = (opts.requestsPerMinute ?? 60) / 60_000;
    this.#burst = opts.burst ?? 10;
    this.#tokens = this.#burst;
    this.#last = this.#now();
  }

  /** Wait for a rate-limit token. Calls are serialized so the bucket is fair. */
  #acquire(): Promise<void> {
    const next = this.#queue.then(async () => {
      const now = this.#now();
      this.#tokens = Math.min(this.#burst, this.#tokens + (now - this.#last) * this.#ratePerMs);
      this.#last = now;
      if (this.#tokens < 1) {
        const wait = Math.ceil((1 - this.#tokens) / this.#ratePerMs);
        await this.#sleep(wait);
        this.#tokens = 1;
        this.#last = this.#now();
      }
      this.#tokens -= 1;
    });
    this.#queue = next.catch(() => {});
    return next;
  }

  #backoff(attempt: number, retryAfter: string | null): number {
    const header = retryAfter ? Number(retryAfter) * 1000 : NaN;
    if (Number.isFinite(header) && header > 0) return Math.min(header, 60_000);
    const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
    return Math.round(base / 2 + this.#random() * (base / 2));
  }

  /** fetch with rate limiting and bounded retries. Returns the final response (any status). */
  async request(url: string, init: RequestInit = {}, opts: { timeoutMs?: number } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has('User-Agent')) headers.set('User-Agent', this.userAgent);
    let lastError: unknown;
    for (let attempt = 0; attempt < this.#maxAttempts; attempt++) {
      await this.#acquire();
      let res: Response;
      try {
        res = await this.#fetch(url, { ...init, headers, signal: AbortSignal.timeout(opts.timeoutMs ?? this.#timeoutMs) });
      } catch (err) {
        lastError = err;
        if (attempt + 1 < this.#maxAttempts) await this.#sleep(this.#backoff(attempt, null));
        continue;
      }
      if (!RETRYABLE.has(res.status) || attempt + 1 === this.#maxAttempts) return res;
      const wait = this.#backoff(attempt, res.headers.get('retry-after'));
      await res.body?.cancel().catch(() => {});
      await this.#sleep(wait);
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new KeepHttpError(`Network error after ${this.#maxAttempts} attempts: ${message}`, 0, MAX_BACKOFF_MS);
  }
}

/** Throw a KeepHttpError for a non-OK response, with a wait hint for 429. */
export async function ensureOk(res: Response, what: string): Promise<Response> {
  if (res.ok) return res;
  const body = await res.text().catch(() => '');
  const retry = res.headers.get('retry-after');
  const retryAfterMs = res.status === 429 ? (retry ? Number(retry) * 1000 : 60_000) : undefined;
  throw new KeepHttpError(`${what} failed: HTTP ${res.status}`, res.status, retryAfterMs, body.slice(0, 500));
}
