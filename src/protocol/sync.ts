// Sync engine: keeps the raw server state of one account and merges
// notes/v1/changes responses into it. The rules, checked against the real Keep:
//   - loop while `truncated`; on `forceFullResync` start over from scratch;
//   - a full sync is built aside and swapped in only when it completes;
//   - a tombstone (no type/parentId) or a node with timestamps.deleted removes
//     the node and its children;
//   - when `userInfo` is present, its labels are the complete list (the key is
//     missing when the account has no labels);
//   - nodes are replaced whole (write responses carry every field too);
//   - writes are serialized; the server has no conflict detection, so callers
//     must build writes from the newest state (see services/);
//   - what a sync changed is reported once, also when it took two tries: a page
//     merged before a later one failed is in the delta of the next sync.
import type { ChangesRequest } from './api.ts';
import type { ChangesResponse, RawLabel, RawNode, RawUserInfo, WriteResult } from './raw.ts';
import { isSet } from './time.ts';

export interface ChangesClient {
  changes(req: ChangesRequest): Promise<ChangesResponse>;
}

export interface SyncState {
  toVersion: string | undefined;
  nodes: Map<string, RawNode>;
  labels: Map<string, RawLabel>;
  /** userInfo without its labels (settings, reminders migration data…). */
  userInfo: Omit<RawUserInfo, 'labels'> | undefined;
  lastSyncAt: number | undefined;
}

export interface SyncDelta {
  full: boolean;
  changed: Set<string>;
  removed: Set<string>;
  labelsChanged: boolean;
}

export interface WriteOutcome {
  response: ChangesResponse;
  results: WriteResult[];
  /** Ids whose write result was not SUCCESS. */
  failed: WriteResult[];
  delta: SyncDelta;
}

export const emptyState = (): SyncState => ({
  toVersion: undefined,
  nodes: new Map(),
  labels: new Map(),
  userInfo: undefined,
  lastSyncAt: undefined,
});

const newDelta = (full: boolean): SyncDelta => ({ full, changed: new Set(), removed: new Set(), labelsChanged: false });

export function isRemoval(node: RawNode): boolean {
  if (isSet(node.timestamps?.deleted)) return true;
  return !node.type && !node.parentId;
}

/** Remove a node and everything below it. */
function removeTree(state: SyncState, id: string, delta: SyncDelta) {
  const queue = [id];
  while (queue.length) {
    const current = queue.pop()!;
    if (state.nodes.delete(current)) delta.removed.add(current);
    delta.changed.delete(current);
    for (const [childId, child] of state.nodes) if (child.parentId === current) queue.push(childId);
  }
}

/** Merge one response into a state. Pure with respect to I/O. */
export function applyResponse(state: SyncState, response: ChangesResponse, delta: SyncDelta): void {
  for (const node of response.nodes ?? []) {
    if (!node?.id) continue;
    if (isRemoval(node)) {
      removeTree(state, node.id, delta);
      delta.removed.add(node.id);
    } else {
      state.nodes.set(node.id, node);
      delta.changed.add(node.id);
      delta.removed.delete(node.id);
    }
  }
  if (response.userInfo) {
    const { labels, ...rest } = response.userInfo;
    const next = new Map<string, RawLabel>();
    for (const label of labels ?? []) if (label?.mainId && !isSet(label.timestamps?.deleted)) next.set(label.mainId, label);
    const before = JSON.stringify([...state.labels.values()].map((l) => [l.mainId, l.name]).sort());
    const after = JSON.stringify([...next.values()].map((l) => [l.mainId, l.name]).sort());
    if (before !== after) delta.labelsChanged = true;
    state.labels = next;
    state.userInfo = rest;
  }
  if (response.toVersion) state.toVersion = response.toVersion;
}

export class SyncEngine {
  state: SyncState;
  readonly #api: ChangesClient;
  readonly #now: () => number;
  readonly #maxPages: number;
  /** What is merged into the state and not reported to the caller yet, because the sync did not finish. */
  #unreported: SyncDelta | undefined;
  #lock: Promise<unknown> = Promise.resolve();

  constructor(api: ChangesClient, state: SyncState = emptyState(), opts: { now?: () => number; maxPages?: number } = {}) {
    this.#api = api;
    this.state = state;
    this.#now = opts.now ?? Date.now;
    // Only a backstop: a stalled server is caught by the toVersion check below.
    // 10,000 pages of 500 nodes is far beyond any real account.
    this.#maxPages = opts.maxPages ?? 10_000;
  }

  /** Run `fn` with exclusive access to the engine (reads and writes never interleave). */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#lock.then(fn, fn);
    this.#lock = run.catch(() => {});
    return run;
  }

  /** Incremental sync (or full when there is no cursor yet, or when asked). */
  sync(opts: { full?: boolean } = {}): Promise<SyncDelta> {
    return this.exclusive(() => this.#sync(opts.full ?? false));
  }

  async #sync(forceFull: boolean, restarted = false): Promise<SyncDelta> {
    const full = forceFull || !this.state.toVersion;
    const target = full ? emptyState() : this.state;
    // An incremental sync merges page by page into the live state.
    const delta = full ? newDelta(true) : (this.#unreported ??= newDelta(false));
    let version = full ? undefined : this.state.toVersion;
    let stalled = 0;
    for (let page = 0; page < this.#maxPages; page++) {
      const response = await this.#api.changes({ targetVersion: version });
      if (response.forceFullResync) {
        if (restarted) throw new Error('Keep asked for a full resync twice in a row');
        return this.#sync(true, true);
      }
      applyResponse(target, response, delta);
      // A big account takes many pages; a page that does not move toVersion
      // forward means the server is stuck.
      if (response.truncated && (!response.toVersion || response.toVersion === version)) {
        if (++stalled >= 3) throw new Error('Keep sync is not advancing: the server keeps sending the same page. Try again later.');
      } else {
        stalled = 0;
      }
      version = response.toVersion ?? version;
      if (!response.truncated) {
        target.lastSyncAt = this.#now();
        if (full) {
          // Report what disappeared compared to the previous state.
          for (const id of this.state.nodes.keys()) if (!target.nodes.has(id)) delta.removed.add(id);
          delta.labelsChanged ||= this.state.labels.size !== target.labels.size;
          this.state = target;
        }
        this.#unreported = undefined;
        return delta;
      }
    }
    throw new Error(`Keep sync did not finish after ${this.#maxPages} pages`);
  }

  /**
   * Send nodes (and optionally the complete label list) at the current cursor
   * and merge the response. Callers build `nodes` from the newest state; the
   * whole operation should run inside exclusive() together with that build.
   */
  async writeUnlocked(nodes: RawNode[], labels?: RawLabel[]): Promise<WriteOutcome> {
    const response = await this.#api.changes({ targetVersion: this.state.toVersion, nodes, labels });
    if (response.forceFullResync) {
      // The write was not applied against a known version: resync and let the caller retry.
      this.#unreported = await this.#sync(true, true);
      throw new Error('Keep asked for a full resync; the change was not saved. Try again.');
    }
    let delta = (this.#unreported ??= newDelta(false));
    applyResponse(this.state, response, delta);
    if (response.truncated) delta = await this.#sync(false);
    this.#unreported = undefined;
    this.state.lastSyncAt = this.#now();
    const results = response.writeResults ?? [];
    return { response, results, failed: results.filter((r) => r.status !== 'SUCCESS'), delta };
  }

  /** Incremental sync for use inside exclusive(). */
  syncUnlocked(): Promise<SyncDelta> {
    return this.#sync(false);
  }

  // --- queries over the current state ---

  get(id: string): RawNode | undefined {
    return this.state.nodes.get(id);
  }

  children(parentId: string): RawNode[] {
    const out: RawNode[] = [];
    for (const node of this.state.nodes.values()) if (node.parentId === parentId) out.push(node);
    return out;
  }

  topLevel(): RawNode[] {
    const out: RawNode[] = [];
    for (const node of this.state.nodes.values()) if (node.parentId === 'root' && (node.type === 'NOTE' || node.type === 'LIST')) out.push(node);
    return out;
  }
}
