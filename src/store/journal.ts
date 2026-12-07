// Journal of every change this server made, for keep_history and keep_undo.
// One encrypted entry per line (base64 of AES-256-GCM). Entries keep the
// server copies of the affected nodes from before the change, so undo can put
// the old field values back on top of the newest state.
//
// Several SuperKeep processes can share one data folder (one per app, one per
// Claude Code session). Entries are only ever appended, never edited in place:
// an undo entry names the entry it reverted (undoOf), and reading derives
// `undone` from that. The one rewrite, taking out entries past retention,
// holds a lock file that appends hold too, so no process loses another's entry.
import { appendFile, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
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
  /** The labels as the change wrote them, so undo reverts only what this change did to them. */
  labelsAfter?: RawLabel[] | undefined;
  /** keep_share: who it added and removed, so undo changes back only those people. */
  shared?: { added: string[]; removed: string[] } | undefined;
  /** Set when read: the id of the undo entry that reverted this one. */
  undone?: string | undefined;
  /** On an undo entry: the entry it reverted. */
  undoOf?: string | undefined;
}

/** A lock older than this was left by a process that died: no holder keeps it more than a moment. */
const STALE_LOCK_MS = 5_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class Journal {
  readonly file: string;
  readonly #lock: string;
  readonly #key: Buffer;
  readonly #aad: string;
  readonly #retentionMs: number;
  readonly #now: () => number;

  constructor(dir: string, email: string, key: Buffer, opts: { retentionDays?: number; now?: () => number } = {}) {
    this.file = join(dir, 'journal.jsonl');
    this.#lock = `${this.file}.lock`;
    this.#key = key;
    this.#aad = `superkeep-journal:${email.toLowerCase()}`;
    this.#retentionMs = (opts.retentionDays ?? 30) * 86_400_000;
    this.#now = opts.now ?? Date.now;
  }

  #encode(entry: JournalEntry): string {
    // `undone` is derived when reading; it is never stored.
    const { undone: _derived, ...stored } = entry;
    return encrypt(this.#key, Buffer.from(JSON.stringify(stored)), this.#aad).toString('base64');
  }

  /**
   * Runs `fn` holding the journal's lock file, shared by every process on this
   * data folder. A lock whose process is gone, or that is older than a few
   * seconds, is taken over.
   */
  async #locked<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(dirname(this.file), { recursive: true });
    for (;;) {
      try {
        const handle = await open(this.#lock, 'wx', 0o600);
        try {
          await handle.writeFile(String(process.pid));
        } finally {
          await handle.close();
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if (await this.#staleLock()) await rm(this.#lock, { force: true });
        else await sleep(20);
      }
    }
    try {
      return await fn();
    } finally {
      await rm(this.#lock, { force: true }).catch(() => {});
    }
  }

  async #staleLock(): Promise<boolean> {
    try {
      const [info, text] = await Promise.all([stat(this.#lock), readFile(this.#lock, 'utf8')]);
      const pid = Number(text);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !alive(pid)) return true;
      return Date.now() - info.mtimeMs > STALE_LOCK_MS;
    } catch {
      return false; // gone already, or being written: try again
    }
  }

  async append(entry: JournalEntry): Promise<void> {
    await this.#locked(() => appendFile(this.file, this.#encode(entry) + '\n', { mode: 0o600 }));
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
    // An undo names what it reverted. Journals written before 0.2.2 also
    // stored `undone` on the reverted entry; both are honored.
    const byId = new Map(kept.map((e) => [e.id, e]));
    for (const e of kept) {
      const target = e.undoOf ? byId.get(e.undoOf) : undefined;
      if (target && !target.undone) target.undone = e.id;
    }
    for (const e of kept) {
      const undo = e.undone ? byId.get(e.undone) : undefined;
      if (undo && !undo.undoOf) undo.undoOf = e.id;
    }
    return { kept, expired };
  }

  /**
   * Takes the entries past retention out of the file (reading only skips
   * them). Returns the entries that stay. Runs once at start.
   */
  async prune(): Promise<JournalEntry[]> {
    try {
      return await this.#locked(async () => {
        const { kept, expired } = await this.#read();
        if (expired) await this.#rewrite(kept);
        return kept;
      });
    } catch {
      return this.entries(); // a file that cannot be rewritten now is pruned next time
    }
  }

  async get(id: string): Promise<JournalEntry | undefined> {
    return (await this.entries()).find((e) => e.id === id);
  }

  /** Only with the lock held, and with entries read inside it. */
  async #rewrite(entries: JournalEntry[]): Promise<void> {
    const tmp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await appendFile(tmp, entries.map((e) => this.#encode(e)).join('\n') + (entries.length ? '\n' : ''), { mode: 0o600, flag: 'wx' });
      await rename(tmp, this.file);
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }
}
