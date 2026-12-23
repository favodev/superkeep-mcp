// Undo of a change to a checklist, and what every undo needs from the journal.
//
// An item has no position in Keep, only a sortValue, and adding or moving one
// can number the whole list again. So undo does not put old numbers back: it
// works out which items the change moved, and puts those back next to the
// neighbours they had. What others did to the list since stays.
//
// An item Keep deleted cannot come back with its id: undo creates it again
// with a new one. Entries keep the old ids, so each undo notes which item is
// which now (`recreated`), and older entries are read through those notes.
import { newItem } from '../protocol/builders.ts';
import { bySortValueDesc, nestedUnder } from '../protocol/model.ts';
import type { RawNode } from '../protocol/raw.ts';
import type { JournalEntry } from '../store/journal.ts';
import { Checklist, checkRule } from './checklist.ts';
import { revertNode } from './revert.ts';
import { clip } from './text.ts';

type Items = ReadonlyMap<string, RawNode>;

/** The id an item has now, whatever id a journal entry knows it by. */
export function currentIds(entries: JournalEntry[]): (id: string) => string {
  const next = new Map(entries.flatMap((e) => Object.entries(e.recreated ?? {})));
  return (id) => {
    const seen = new Set<string>();
    while (next.has(id) && !seen.has(id)) {
      seen.add(id);
      id = next.get(id)!;
    }
    return id;
  };
}

/** What a journal entry changed, with the ids the items have now. */
export interface Change {
  before: RawNode[];
  /** Missing in entries written before 0.3.0. */
  after: Items | undefined;
  created: Set<string>;
  /** Items moved to another list: the item that left → the one that arrived. */
  moved: ReadonlyMap<string, string>;
}

export function changeOf(entry: JournalEntry, id: (id: string) => string): Change {
  const now = (n: RawNode): RawNode => ({ ...n, id: id(n.id), ...(n.superListItemId ? { superListItemId: id(n.superListItemId) } : {}) });
  return {
    before: entry.before.map(now),
    after: entry.after && new Map(entry.after.map(now).map((n) => [n.id, n])),
    created: new Set(entry.created.map(id)),
    moved: new Map(Object.entries(entry.moved ?? {}).map(([from, to]) => [id(from), id(to)])),
  };
}

const isItemOf = (noteId: string) => (n: RawNode) => n.type === 'LIST_ITEM' && n.parentId === noteId;

/** The items of a note right before and right after `entry`, going back from the ones it has now through the changes made since. */
export function itemsAround(noteId: string, now: RawNode[], entries: JournalEntry[], entry: JournalEntry, id: (id: string) => string): { old: Items; made: Items } {
  const state = new Map(now.map((i) => [i.id, i]));
  const back = (change: Change) => {
    for (const created of change.created) state.delete(created);
    for (const n of change.before.filter(isItemOf(noteId))) state.set(n.id, n);
  };
  for (let k = entries.length - 1; k >= 0 && entries[k] !== entry; k--) back(changeOf(entries[k]!, id));
  const change = changeOf(entry, id);
  for (const n of change.after?.values() ?? []) if (isItemOf(noteId)(n)) state.set(n.id, n);
  const made = new Map(state);
  back(change);
  return { old: state, made };
}

const TOP = '';

/** Items by the one they are nested under (TOP: none), each group from top to bottom. */
type Groups = Map<string, string[]>;

function join(groups: Groups, parent: string, id: string): void {
  const group = groups.get(parent);
  if (group) group.push(id);
  else groups.set(parent, [id]);
}

function groupsOf(items: Items): Groups {
  const list = [...items.values()].sort(bySortValueDesc);
  const ids = new Set(list.map((i) => i.id));
  const out: Groups = new Map();
  for (const item of list) join(out, nestedUnder(item, ids) ?? TOP, item.id);
  return out;
}

/** The parent of each item (TOP: none). */
const parentsOf = (groups: Groups) => new Map([...groups].flatMap(([parent, ids]) => ids.map((id) => [id, parent] as const)));

/** The heaviest choice of positions whose ranks rise: the items that kept their order. */
function keptOrder(ranks: number[], weights: number[]): Set<number> {
  const best: number[] = [];
  const previous: number[] = [];
  let end = -1;
  for (let i = 0; i < ranks.length; i++) {
    let from = -1;
    for (let j = 0; j < i; j++) if (ranks[j]! < ranks[i]! && (from === -1 || best[j]! > best[from]!)) from = j;
    best.push(weights[i]! + (from === -1 ? 0 : best[from]!));
    previous.push(from);
    if (end === -1 || best[i]! > best[end]!) end = i;
  }
  const out = new Set<number>();
  for (; end !== -1; end = previous[end]!) out.add(end);
  return out;
}

/** The items with another place in `to`: nested elsewhere, or passed by their siblings. New numbers alone are not a move. */
function moves(from: Items, to: Items): Set<string> {
  const out = new Set<string>();
  const after = groupsOf(to);
  for (const [parent, ids] of groupsOf(from)) {
    const rank = new Map((after.get(parent) ?? []).map((id, k) => [id, k]));
    const siblings: string[] = [];
    for (const id of ids) {
      if (rank.has(id)) siblings.push(id);
      else if (to.has(id)) out.add(id);
    }
    // Of two items that changed places, the one with another number is the one that was moved.
    const kept = keptOrder(
      siblings.map((id) => rank.get(id)!),
      siblings.map((id) => (from.get(id)!.sortValue === to.get(id)!.sortValue ? siblings.length + 1 : 1)),
    );
    siblings.forEach((id, k) => {
      if (!kept.has(k)) out.add(id);
    });
  }
  return out;
}

/** The `moved` items that are where they were in `old`: under the same one, and between the same siblings, not counting the moved ones. */
function inPlace(moved: ReadonlySet<string>, old: Groups, now: Groups): Set<string> {
  const out = new Set<string>();
  const wasUnder = parentsOf(old);
  for (const [parent, ids] of now) {
    // How many of the siblings that stayed are above each item, then and now.
    const stayed = new Set(ids.filter((id) => !moved.has(id) && wasUnder.get(id) === parent));
    const above = (group: string[]) => {
      let count = 0;
      return new Map(group.map((id) => [id, stayed.has(id) ? count++ : count]));
    };
    const [then, today] = [above(old.get(parent) ?? []), above(ids)];
    for (const id of ids) if (moved.has(id) && then.get(id) === today.get(id)) out.add(id);
  }
  return out;
}

export interface ListUndo {
  /** The list as undo leaves it. */
  list: Checklist;
  /** Items created again. */
  fresh: RawNode[];
  recreated: Map<string, string>;
  /** Items that came back from another list: the one there → the one here. */
  returned: Map<string, string>;
  /** Items the change had added, now taken out. */
  removed: RawNode[];
  overwrites: { now: string; back: string }[];
  warnings: string[];
}

const quoted = (n: RawNode) => `"${clip(n.text ?? '', 60)}"`;

/**
 * Reverts what a change did to one checklist. `get` reads any item as it is
 * now, for the ones the change moved to another list.
 */
export function undoList(note: RawNode, now: RawNode[], change: Change, around: { old: Items; made: Items }, get: (id: string) => RawNode | undefined): ListUndo {
  const list = new Checklist(now);
  const out: ListUndo = { list, fresh: [], recreated: new Map(), returned: new Map(), removed: [], overwrites: [], warnings: [] };
  const { after } = change;
  const arrived = new Set(change.moved.values());

  out.removed = list.items.filter((i) => change.created.has(i.id));
  for (const item of out.removed) {
    const made = after?.get(item.id);
    // One that goes back to the list it came from takes its text along.
    if (made && !arrived.has(item.id) && (made.text ?? '') !== (item.text ?? '')) out.overwrites.push({ now: item.text ?? '', back: 'removed' });
  }
  list.remove(out.removed);

  for (const before of change.before.filter(isItemOf(note.id))) {
    const here = list.get(before.id);
    if (here) {
      // Still here although the change deleted it: Keep did not do it, so there is nothing to put back.
      if (after && !after.has(before.id)) continue;
      const back = revertNode(before, after?.get(before.id), here, () => true);
      out.overwrites.push(...back.overwrites);
      Object.assign(here, back.changes);
      continue;
    }
    // Still there after the change, so it was removed since, by someone who meant it.
    if (after?.has(before.id)) {
      out.warnings.push(`Could not restore ${quoted(before)}: it no longer exists.`);
      continue;
    }
    const content = { text: before.text ?? '', checked: !!before.checked };
    const to = change.moved.get(before.id);
    if (to) {
      const there = get(to);
      if (!there) {
        out.warnings.push(`${quoted(before)} was moved or removed again since, so it was not brought back.`);
        continue;
      }
      // Moving it changed its list, not what it says: what was edited there since comes back with it.
      const back = revertNode(before, after?.get(to), there, () => true);
      out.overwrites.push(...back.overwrites);
      Object.assign(content, { text: there.text ?? '', checked: !!there.checked }, back.changes);
    }
    const item = newItem(note, content.text, { sortValue: before.sortValue ?? '0', checked: content.checked });
    out.fresh.push(item);
    out.recreated.set(before.id, item.id);
    if (to) out.returned.set(to, item.id);
  }

  place(out, now, around);
  out.warnings.push(...checkRule(list.items));
  return out;
}

/** Puts the items the change moved or took out back where they were. */
function place(out: ListUndo, now: RawNode[], { old, made }: { old: Items; made: Items }): void {
  const { list } = out;
  const present = new Map(now.map((i) => [i.id, i]));
  const oldGroups = groupsOf(old);
  const moved = moves(old, made);
  const since = moves(made, present);
  const back = inPlace(moved, oldGroups, groupsOf(present));
  const byId = new Map(list.items.map((i) => [i.id, i]));
  const going = new Map(out.fresh.map((i) => [i.id, i]));
  for (const id of moved) {
    const item = byId.get(id);
    if (!item || back.has(id)) continue; // gone, or back where it was already
    if (since.has(id)) out.warnings.push(`The place of ${quoted(item)} in the list was changed again since, so it stays as it is.`);
    else going.set(id, item);
  }
  if (!going.size) return;

  const idNow = (id: string) => out.recreated.get(id) ?? id;
  const all = new Map([...list.items, ...out.fresh].map((i) => [i.id, i]));
  for (const [oldId, under] of parentsOf(oldGroups)) {
    const item = going.get(idNow(oldId));
    if (!item) continue;
    const parent = under === TOP ? undefined : idNow(under);
    if (parent && !all.has(parent) && byId.has(item.id)) going.delete(item.id); // nothing to go back under: it stays where it is
    else item.superListItemId = parent && all.has(parent) ? parent : null;
  }
  if (!going.size) return;
  // Keep nests one level only, and the list may be nested in another way by now.
  const parents = new Set([...all.values()].map((i) => i.superListItemId));
  for (const item of going.values()) {
    const parent = item.superListItemId ? all.get(item.superListItemId)! : undefined;
    if (!parent) continue;
    if (parents.has(item.id)) {
      item.superListItemId = null;
      out.warnings.push(`${quoted(item)} was indented before, and stays at the top level: it has items indented under it now.`);
    } else if (parent.superListItemId && all.has(parent.superListItemId)) {
      item.superListItemId = parent.superListItemId;
      out.warnings.push(`${quoted(item)} went back next to ${quoted(parent)} and not under it: that one is indented itself now.`);
    }
  }

  const groups: Groups = new Map();
  for (const item of list.items) if (!going.has(item.id)) join(groups, item.superListItemId && all.has(item.superListItemId) ? item.superListItemId : TOP, item.id);
  for (const [parent, ids] of oldGroups)
    ids.forEach((oldId, at) => {
      const item = going.get(idNow(oldId));
      if (!item) return;
      const group = groups.get(item.superListItemId ?? TOP) ?? [];
      /** The nearest of these that is in the group. */
      const near = (candidates: Iterable<string>) => {
        for (const id of candidates) {
          const index = group.indexOf(idNow(id));
          if (index !== -1) return index;
        }
        return undefined;
      };
      // After the nearest of the ones that were above it. The item it was under counts as above, for one that cannot go back under it.
      const above = near([...ids.slice(0, at).reverse(), parent]);
      group.splice(above !== undefined ? above + 1 : (near(ids.slice(at + 1)) ?? group.length), 0, item.id);
      groups.set(item.superListItemId ?? TOP, group);
      const value = old.get(oldId)?.sortValue;
      if (value) item.sortValue = value;
    });
  list.arrange((groups.get(TOP) ?? []).flatMap((id) => [id, ...(groups.get(id) ?? [])]).map((id) => all.get(id)!));
}
