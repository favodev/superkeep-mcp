// Encrypted on-disk snapshot of the sync state, so the server starts instantly
// and only fetches the delta. Format: "SKC1" + AES-256-GCM(gzip(JSON)).
// Writes are atomic (temp file + rename); a corrupt or foreign file is ignored.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { constants, gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import type { RawLabel, RawNode } from '../protocol/raw.ts';
import type { SyncState } from '../protocol/sync.ts';
import { decrypt, encrypt } from './crypto.ts';

// zlib runs on the thread pool: a big account (20,000 notes, ~80 MB of JSON)
// never blocks requests while the cache is written or read. Fastest level:
// the file is local, so speed matters more than its size.
const gzip = promisify(gzipCb);
const gunzip = promisify(gunzipCb);
const GZIP = { level: constants.Z_BEST_SPEED };

const MAGIC = Buffer.from('SKC1');
const FORMAT = 1;

interface SnapshotJson {
  format: number;
  email: string;
  toVersion: string | undefined;
  nodes: RawNode[];
  labels: RawLabel[];
  userInfo: SyncState['userInfo'];
  lastSyncAt: number | undefined;
}

export class SnapshotStore {
  readonly file: string;
  readonly #key: Buffer;
  readonly #email: string;

  constructor(dir: string, email: string, key: Buffer) {
    this.file = join(dir, 'cache.bin');
    this.#key = key;
    this.#email = email.toLowerCase();
  }

  get #aad() {
    return `superkeep-cache:${this.#email}`;
  }

  async load(): Promise<SyncState | null> {
    let data: Buffer;
    try {
      data = await readFile(this.file);
    } catch {
      return null;
    }
    try {
      if (!data.subarray(0, 4).equals(MAGIC)) return null;
      const json = JSON.parse((await gunzip(decrypt(this.#key, data.subarray(4), this.#aad))).toString('utf8')) as SnapshotJson;
      if (json.format !== FORMAT || json.email !== this.#email) return null;
      return {
        toVersion: json.toVersion,
        nodes: new Map(json.nodes.map((n) => [n.id, n])),
        labels: new Map(json.labels.map((l) => [l.mainId, l])),
        userInfo: json.userInfo,
        lastSyncAt: json.lastSyncAt,
      };
    } catch {
      return null; // wrong key, corruption, old format: start from a full sync
    }
  }

  async save(state: SyncState): Promise<void> {
    const json: SnapshotJson = {
      format: FORMAT,
      email: this.#email,
      toVersion: state.toVersion,
      nodes: [...state.nodes.values()],
      labels: [...state.labels.values()],
      userInfo: state.userInfo,
      lastSyncAt: state.lastSyncAt,
    };
    const data = Buffer.concat([MAGIC, encrypt(this.#key, await gzip(Buffer.from(JSON.stringify(json)), GZIP), this.#aad)]);
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, data, { mode: 0o600 });
    try {
      await rename(tmp, this.file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }
}
