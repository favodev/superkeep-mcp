// A simulated Keep backend with the semantics of the real one:
// versions and paging, last write wins (no conflict detection), tombstones,
// labels as a full list (key omitted when empty), serverIds, writeResults per
// note, and the checked parent/child rule.
import type { ChangesRequest } from '../../src/protocol/api.ts';
import type { ChangesResponse, RawLabel, RawNode } from '../../src/protocol/raw.ts';
import type { ChangesClient } from '../../src/protocol/sync.ts';
import { isSet } from '../../src/protocol/time.ts';

interface Stored {
  node: RawNode;
  v: number;
  tombstone?: boolean;
}

export class FakeKeep implements ChangesClient {
  version = 0;
  pageSize = 500;
  readonly store = new Map<string, Stored>();
  labels: RawLabel[] = [];
  labelsV = 0;
  readonly requests: ChangesRequest[] = [];
  /** When set, the next call fails with this error before doing anything. */
  failNext: Error | undefined;
  /** When set, the next call is applied and then fails, as if the answer got lost on the way back. */
  loseNextResponse: Error | undefined;
  /** When set, this many calls after the next one fail too (an outage). */
  outageCalls = 0;

  async changes(req: ChangesRequest): Promise<ChangesResponse> {
    this.requests.push(structuredClone(req));
    if (this.outageCalls > 0 && !this.failNext && !this.loseNextResponse) {
      this.outageCalls--;
      throw new Error('network down');
    }
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      throw err;
    }
    const lose = this.loseNextResponse;
    this.loseNextResponse = undefined;
    const response = this.#handle(req);
    if (lose) throw lose;
    return response;
  }

  #handle(req: ChangesRequest): ChangesResponse {
    const since = req.targetVersion ? Number(req.targetVersion.slice(1)) : -1;
    const writeResults: { id: string; status: string }[] = [];
    if (req.nodes?.length) {
      const touchedNotes = new Set<string>();
      // Verified 2026-12-04: when a note changes type, Keep drops the children it
      // had before the write, even ones patched in the same request.
      const retyped = new Set(req.nodes.filter((n) => n.parentId === 'root' && n.type && this.get(n.id) && this.get(n.id)!.type !== n.type).map((n) => n.id));
      const dropped = [...this.store.values()].filter((s) => !s.tombstone && retyped.has(s.node.parentId ?? '')).map((s) => s.node);
      for (const n of req.nodes) {
        this.#write(n);
        touchedNotes.add(n.parentId === 'root' ? n.id : (n.parentId ?? n.id));
      }
      for (const old of dropped) this.#write({ id: old.id, parentId: old.parentId, timestamps: { deleted: new Date().toISOString() } });
      this.#checkedRule(req.nodes);
      for (const id of touchedNotes) writeResults.push({ id, status: 'SUCCESS' });
    }
    if (req.labels) {
      this.labels = structuredClone(req.labels).filter((l) => !isSet(l.timestamps?.deleted));
      this.labelsV = ++this.version;
    }
    const changed = [...this.store.values()].filter((s) => s.v > since && !(since === -1 && s.tombstone)).sort((a, b) => a.v - b.v);
    const page = changed.slice(0, this.pageSize);
    const truncated = changed.length > this.pageSize;
    const toV = truncated ? page[page.length - 1]!.v : this.version;
    const response: ChangesResponse = {
      kind: 'notes#downSync',
      toVersion: `v${toV}`,
      nodes: page.map((s) => structuredClone(s.node)),
      truncated,
      forceFullResync: false,
      ...(writeResults.length ? { writeResults } : {}),
    };
    if (since === -1 || this.labelsV > since) {
      response.userInfo = { settings: { singleSettings: [] }, ...(this.labels.length ? { labels: structuredClone(this.labels) } : {}) };
    }
    return response;
  }

  #write(n: RawNode) {
    const v = ++this.version;
    const existing = this.store.get(n.id);
    const node = structuredClone(n);
    node.serverId = existing?.node.serverId ?? `srv-${n.id}`;
    if (node.parentId && node.parentId !== 'root') node.parentServerId = this.store.get(node.parentId)?.node.serverId ?? null;
    if (node.labelIds) node.labelIds = node.labelIds.map((l) => ({ labelId: l.labelId }));
    if (isSet(node.timestamps?.deleted)) {
      this.store.set(n.id, { node: { id: n.id, serverId: node.serverId, timestamps: { deleted: node.timestamps!.deleted } }, v, tombstone: true });
      for (const [id, s] of this.store) if (s.node.parentId === n.id) this.store.delete(id);
      return;
    }
    this.store.set(n.id, { node, v });
  }

  /** A parent item stays checked only if all its children are checked; unchecking a child unchecks the parent. */
  #checkedRule(written: RawNode[]) {
    const items = [...this.store.values()].filter((s) => !s.tombstone && s.node.type === 'LIST_ITEM');
    for (const s of items) {
      const kids = items.filter((k) => k.node.superListItemId === s.node.id);
      if (s.node.checked && kids.some((k) => !k.node.checked)) {
        s.node.checked = false;
        s.v = ++this.version;
      }
    }
    void written;
  }

  /** Plain-JSON copy of the whole server, to hand to another process. */
  toJSON() {
    return { version: this.version, labelsV: this.labelsV, labels: this.labels, store: [...this.store.entries()] };
  }

  static fromJSON(data: ReturnType<FakeKeep['toJSON']>): FakeKeep {
    const fake = new FakeKeep();
    fake.version = data.version;
    fake.labelsV = data.labelsV;
    fake.labels = data.labels;
    for (const [id, stored] of data.store) fake.store.set(id, stored);
    return fake;
  }

  /** Another device edits a node directly on the server. */
  external(id: string, changes: Partial<RawNode>) {
    const s = this.store.get(id);
    if (!s) throw new Error(`no node ${id}`);
    Object.assign(s.node, changes);
    s.v = ++this.version;
  }

  /** Seed a node as if it had always been on the server. */
  seed(node: RawNode) {
    this.#write(node);
  }

  get(id: string): RawNode | undefined {
    const s = this.store.get(id);
    return s && !s.tombstone ? s.node : undefined;
  }

  topLevel(): RawNode[] {
    return [...this.store.values()].filter((s) => !s.tombstone && s.node.parentId === 'root').map((s) => s.node);
  }
}
