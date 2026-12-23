// A simulated Keep backend with the semantics of the real one:
// versions and paging, last write wins (no conflict detection), tombstones,
// labels as a full list (key omitted when empty), serverIds, writeResults per
// note, the checked parent/child rule, and share requests that change who is
// on a note. Like the real one (see test/fixtures/recorded) it leaves empty
// fields out of its answers and adds the server id of the parent to nested
// items. FakeMedia adds uploads, downloads and version history.
import type { ChangesRequest, RevisionPage } from '../../src/protocol/api.ts';
import type { ChangesResponse, RawBlob, RawLabel, RawNode } from '../../src/protocol/raw.ts';
import type { MediaClient } from '../../src/services/keep.ts';
import type { ChangesClient } from '../../src/protocol/sync.ts';
import { isSet } from '../../src/protocol/time.ts';

interface Stored {
  node: RawNode;
  v: number;
  tombstone?: boolean;
}

export class FakeKeep implements ChangesClient {
  /** The signed-in account: owner of the notes it shares. */
  owner = 'me@example.com';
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
  /** Notes (top-level ids) whose writes Keep answers with a failure and does not apply. */
  readonly refuse = new Set<string>();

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
        const note = n.parentId === 'root' ? n.id : (n.parentId ?? n.id);
        touchedNotes.add(note);
        if (!this.refuse.has(note)) this.#write(n);
      }
      for (const old of dropped) this.#write({ id: old.id, parentId: old.parentId, timestamps: { deleted: new Date().toISOString() } });
      this.#checkedRule(req.nodes);
      for (const id of touchedNotes) writeResults.push({ id, status: this.refuse.has(id) ? 'INVALID' : 'SUCCESS' });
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
      nodes: page.map((s) => this.#answer(s.node)),
      truncated,
      forceFullResync: false,
      ...(writeResults.length ? { writeResults } : {}),
    };
    if (since === -1 || this.labelsV > since) {
      response.userInfo = { settings: { singleSettings: [] }, ...(this.labels.length ? { labels: structuredClone(this.labels) } : {}) };
    }
    return response;
  }

  /** A node as Keep sends it: no empty title, text, labels or parent, and of the body of a text note only the text. */
  #answer(stored: RawNode): RawNode {
    const node = structuredClone(stored);
    if (!node.title) delete node.title;
    if (!node.text) delete node.text;
    if (node.type === 'LIST_ITEM' && this.get(node.parentId ?? '')?.type === 'NOTE') {
      delete node.checked;
      delete node.sortValue;
    }
    if (!node.labelIds?.length) delete node.labelIds;
    delete node.superListItemServerId;
    const parent = node.superListItemId ? this.get(node.superListItemId) : undefined;
    if (parent?.serverId) node.superListItemServerId = parent.serverId;
    if (!node.superListItemId) delete node.superListItemId;
    return node;
  }

  #write(n: RawNode) {
    const v = ++this.version;
    const existing = this.store.get(n.id);
    const node = structuredClone(n);
    // Sent with the server id of another parent, the server id wins: a client must not send an old one along.
    if (node.superListItemServerId) node.superListItemId = [...this.store.values()].find((s) => s.node.serverId === node.superListItemServerId)?.node.id ?? null;
    node.serverId = existing?.node.serverId ?? `srv-${n.id}`;
    if (node.parentId && node.parentId !== 'root') node.parentServerId = this.store.get(node.parentId)?.node.serverId ?? null;
    if (node.labelIds) node.labelIds = node.labelIds.map((l) => ({ labelId: l.labelId }));
    if (node.shareRequests) {
      // Keep lists the owner once a note is shared, and drops the request itself.
      let roles = [...(node.roleInfo ?? [])];
      if (!roles.length) roles.push({ email: this.owner, role: 'O' });
      for (const r of node.shareRequests) {
        const email = r.email.toLowerCase();
        if (r.type === 'WR' && !roles.some((x) => x.email?.toLowerCase() === email)) roles.push({ email, role: 'W' });
        if (r.type === 'RM') roles = roles.filter((x) => x.email?.toLowerCase() !== email || x.role === 'O');
      }
      node.roleInfo = roles.length > 1 ? roles : [];
      delete node.shareRequests;
    }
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

/** Attachments and version history, as Keep's media and revision endpoints answer. */
export class FakeMedia implements MediaClient {
  readonly files = new Map<string, { bytes: Buffer; mimetype: string }>();
  readonly uploads: { noteServerId: string; blobServerId: string; bytes: number; mimetype: string }[] = [];
  readonly history = new Map<string, { page: RevisionPage; html: Record<string, string> }>();
  /** When set, the next upload fails with this error. */
  failUpload: Error | undefined;

  readonly keep: FakeKeep;

  constructor(keep: FakeKeep) {
    this.keep = keep;
  }

  async uploadMedia(noteServerId: string, blobServerId: string, bytes: Buffer, mimetype: string): Promise<RawBlob | undefined> {
    if (this.failUpload) {
      const err = this.failUpload;
      this.failUpload = undefined;
      throw err;
    }
    const stored = [...this.keep.store.values()].find((s) => !s.tombstone && s.node.serverId === blobServerId);
    if (!stored || stored.node.parentServerId !== noteServerId) throw new Error('HTTP 404');
    this.uploads.push({ noteServerId, blobServerId, bytes: bytes.length, mimetype });
    this.files.set(blobServerId, { bytes, mimetype });
    stored.node.blob = { ...stored.node.blob, is_uploaded: true, media_id: `media-${blobServerId}` };
    stored.v = ++this.keep.version;
    return stored.node.blob;
  }

  async mediaLink(_noteServerId: string, blobServerId: string): Promise<string> {
    return `https://media.example/${blobServerId}`;
  }

  async download(link: string): Promise<{ bytes: Buffer; contentType: string }> {
    const file = this.files.get(link.split('/').pop()!);
    if (!file) throw new Error('HTTP 404');
    return { bytes: file.bytes, contentType: file.mimetype };
  }

  /**
   * Pages like Keep (checked 2026-12-05): pageSize tiles, newest first, the
   * ones below fromRevision when it is given; nextRevision (the last revision
   * of the page) only while older ones remain.
   */
  async revisions(noteServerId: string, opts: { pageSize?: number; fromRevision?: string } = {}): Promise<RevisionPage> {
    const { nextRevision: _seeded, ...head } = this.history.get(noteServerId)?.page ?? { revisionTiles: [] };
    const older = (head.revisionTiles ?? []).filter((t) => opts.fromRevision === undefined || Number(t.revision) < Number(opts.fromRevision));
    const tiles = older.slice(0, opts.pageSize ?? 20);
    return { ...head, revisionTiles: tiles, ...(tiles.length < older.length ? { nextRevision: Number(tiles[tiles.length - 1]!.revision) } : {}) };
  }

  async revisionHtml(noteServerId: string, revision: string): Promise<string> {
    const html = this.history.get(noteServerId)?.html[revision];
    if (html === undefined) throw new Error('HTTP 404');
    return html;
  }
}
