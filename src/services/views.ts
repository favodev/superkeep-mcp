// Note views and the search index, kept in step with the sync state. After a
// sync only the notes touched by the delta are rebuilt.
import { childIndex, toNoteView, type NoteView } from '../protocol/model.ts';
import type { RawNode } from '../protocol/raw.ts';
import type { SyncDelta, SyncState } from '../protocol/sync.ts';
import { SearchIndex } from '../store/search.ts';

export class ViewCache {
  readonly index = new SearchIndex();
  readonly #email: string;
  #views = new Map<string, NoteView>();
  /** Child node id (item, attachment) → id of its note. */
  #owner = new Map<string, string>();

  constructor(email: string) {
    this.#email = email;
  }

  get views(): ReadonlyMap<string, NoteView> {
    return this.#views;
  }

  get(id: string): NoteView | undefined {
    return this.#views.get(id);
  }

  rebuild(state: SyncState): void {
    const kids = childIndex(state.nodes.values());
    this.#views = new Map();
    this.#owner = new Map();
    for (const node of state.nodes.values()) {
      if (node.parentId !== 'root' || (node.type !== 'NOTE' && node.type !== 'LIST')) continue;
      const children = kids.get(node.id) ?? [];
      this.#views.set(node.id, toNoteView(node, children, state.labels, this.#email));
      for (const c of children) this.#owner.set(c.id, node.id);
    }
    this.index.rebuild(this.#views.values());
  }

  /** Rebuild only the notes the delta touched (all of them when labels changed: names are denormalized). */
  update(state: SyncState, delta: SyncDelta): void {
    if (delta.full || delta.labelsChanged) return this.rebuild(state);
    const touched = new Set<string>();
    for (const id of [...delta.changed, ...delta.removed]) {
      const node = state.nodes.get(id);
      if (node?.parentId === 'root') touched.add(id);
      else if (node?.parentId) touched.add(node.parentId);
      else touched.add(this.#owner.get(id) ?? id);
    }
    if (!touched.size) return;
    const kids = new Map<string, RawNode[]>();
    for (const node of state.nodes.values()) {
      if (node.parentId && touched.has(node.parentId)) {
        const list = kids.get(node.parentId) ?? [];
        list.push(node);
        kids.set(node.parentId, list);
      }
    }
    for (const id of touched) {
      const node = state.nodes.get(id);
      const old = this.#views.get(id);
      if (old) {
        for (const item of old.items) this.#owner.delete(item.id);
        for (const a of old.attachments) this.#owner.delete(a.id);
      }
      if (!node || node.parentId !== 'root' || (node.type !== 'NOTE' && node.type !== 'LIST')) {
        this.#views.delete(id);
        this.index.remove(id);
        continue;
      }
      const children = kids.get(id) ?? [];
      const view = toNoteView(node, children, state.labels, this.#email);
      this.#views.set(id, view);
      for (const c of children) this.#owner.set(c.id, id);
      this.index.upsert(view);
    }
  }
}
