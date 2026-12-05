// Opaque search cursors: random ids that point to a result list kept in
// memory. They expire, belong to one account and authorize nothing.
import { randomBytes } from 'node:crypto';

const TTL_MS = 15 * 60_000;
const MAX_CURSORS = 64;

interface Page {
  account: string;
  ids: string[];
  offset: number;
  expires: number;
}

export class CursorStore {
  readonly #pages = new Map<string, Page>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  create(account: string, ids: string[], offset: number): string {
    const now = this.#now();
    for (const [k, p] of this.#pages) if (p.expires <= now) this.#pages.delete(k);
    while (this.#pages.size >= MAX_CURSORS) this.#pages.delete(this.#pages.keys().next().value!);
    const id = `cur_${randomBytes(9).toString('base64url')}`;
    this.#pages.set(id, { account, ids, offset, expires: now + TTL_MS });
    return id;
  }

  get(cursor: string, account: string): { ids: string[]; offset: number } | undefined {
    const p = this.#pages.get(cursor);
    if (!p || p.account !== account || p.expires <= this.#now()) return undefined;
    return { ids: p.ids, offset: p.offset };
  }
}
