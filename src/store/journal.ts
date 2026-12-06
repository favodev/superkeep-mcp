// Journal of every change this server made, for keep_history and keep_undo.
// One encrypted entry per line (base64 of AES-256-GCM). Entries keep the
// server copies of the affected nodes from before the change, so undo can put
// the old field values back on top of the newest state.
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { RawLabel, RawNode } from '../protocol/raw.ts';
import { decrypt, encrypt } from './crypto.ts';

export interface JournalEntry {
  id: string;
  at: string;
  tool: string;
  /** One line a person can read: "Added 2 items to “Compras”". */
  summary: string;
  noteIds: string[];
  /** Server copies before the change (top-level nodes and items). Created nodes are listed in `created`. */
  before: RawNode[];
  created: string[];
  labelsBefore?: RawLabel[] | undefined;
  /** keep_share: who it added and removed, so undo changes back only those people. */
  shared?: { added: string[]; removed: string[] } | undefined;
  undone?: string | undefined;
  undoOf?: string | undefined;
}

export class Journal {
  readonly file: string;
  readonly #key: Buffer;
  readonly #aad: string;
  readonly #retentionMs: number;
  readonly #now: () => number;

  constructor(dir: string, email: string, key: Buffer, opts: { retentionDays?: number; now?: () => number } = {}) {
    this.file = join(dir, 'journal.jsonl');
    this.#key = key;
    this.#aad = `superkeep-journal:${email.toLowerCase()}`;
    this.#retentionMs = (opts.retentionDays ?? 30) * 86_400_000;
    this.#now = opts.now ?? Date.now;
  }

  #encode(entry: JournalEntry): string {
    return encrypt(this.#key, Buffer.from(JSON.stringify(entry)), this.#aad).toString('base64');
  }

  async append(entry: JournalEntry): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await appendFile(this.file, this.#encode(entry) + '\n', { mode: 0o600 });
  }

  /** All readable entries within retention, oldest first. Unreadable lines are skipped. */
  async entries(): Promise<JournalEntry[]> {
    return (await this.#read()).kept;
  }

  async #read(): Promise<{ kept: JournalEntry[]; expired: number }> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch {
      return { kept: [], expired: 0 };
    }
    const cutoff = this.#now() - this.#retentionMs;
    const kept: JournalEntry[] = [];
    let expired = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(decrypt(this.#key, Buffer.from(line, 'base64'), this.#aad).toString('utf8')) as JournalEntry;
        if (Date.parse(entry.at) >= cutoff) kept.push(entry);
        else expired++;
      } catch {
        // wrong key or a torn line: skip
      }
    }
    return { kept, expired };
  }

  /**
   * Takes the entries past retention out of the file (reading only skips
   * them). Returns the entries that stay. Runs once at start.
   */
  async prune(): Promise<JournalEntry[]> {
    const { kept, expired } = await this.#read();
    if (expired) await this.rewrite(kept).catch(() => {}); // a file that cannot be rewritten now is pruned next time
    return kept;
  }

  async get(id: string): Promise<JournalEntry | undefined> {
    return (await this.entries()).find((e) => e.id === id);
  }

  /** Rewrite the file (drops expired entries); used to mark an entry undone. */
  async rewrite(entries: JournalEntry[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, entries.map((e) => this.#encode(e)).join('\n') + (entries.length ? '\n' : ''), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  /** Links a change and the undo that reverted it, both ways. */
  async markUndone(id: string, undoEntryId: string): Promise<void> {
    const all = await this.entries();
    const entry = all.find((e) => e.id === id);
    if (!entry) return;
    entry.undone = undoEntryId;
    const undo = all.find((e) => e.id === undoEntryId);
    if (undo) undo.undoOf = id;
    await this.rewrite(all);
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }
}
