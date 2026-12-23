// What undo puts back on one node. A change is known by the node before it and
// right after it, both as Keep held them: undo reverts the fields that differ
// between the two and leaves the rest as it is now, so what was done since, on
// the phone or here, survives. Where an item goes in its list: see undo.ts.
//
// Keep leaves empty fields out of its answers (no labelIds on a note without
// labels, no superListItemId on a top-level item, no title), so a missing
// field means its empty value, never "unknown".
import type { RawNode } from '../protocol/raw.ts';
import { EPOCH, isSet } from '../protocol/time.ts';

/** Every field a change can touch, with its empty value. */
const NOTE_FIELDS = { type: 'NOTE', title: '', color: 'DEFAULT', isPinned: false, isArchived: false } as const;
const ITEM_FIELDS = { text: '', checked: false } as const;
const PLACE_FIELDS = { sortValue: '0', superListItemId: null } as const;
type Field = keyof typeof NOTE_FIELDS | keyof typeof ITEM_FIELDS;

const fieldsOf = (n: RawNode): Partial<Record<Field, unknown>> => (n.type === 'LIST_ITEM' ? ITEM_FIELDS : n.type === 'BLOB' ? {} : NOTE_FIELDS);
const labelsOf = (n: RawNode) => (n.labelIds ?? []).filter((l) => !isSet(l.deleted)).map((l) => l.labelId);
const trashed = (n: RawNode) => isSet(n.timestamps?.trashed);

/** The part of a node undo needs to know what a change did: kept in the journal. */
export function undoableCopy(n: RawNode): RawNode {
  const out: RawNode = { id: n.id };
  for (const key of ['parentId', 'type', 'title', 'text', 'checked', 'color', 'isPinned', 'isArchived', 'labelIds', 'sortValue', 'superListItemId'] as const)
    if (n[key] !== undefined) (out as Record<string, unknown>)[key] = structuredClone(n[key]);
  if (isSet(n.timestamps?.trashed)) out.timestamps = { trashed: n.timestamps.trashed };
  return out;
}

/** The fields in which two copies of a node say something different, each with its value. */
function contentOf(n: RawNode): Map<string, string> {
  const fields = Object.entries({ ...fieldsOf(n), ...(n.type === 'LIST_ITEM' ? PLACE_FIELDS : {}) });
  const out = new Map(fields.map(([key, empty]) => [key, String(n[key] ?? empty)]));
  if (n.type !== 'LIST_ITEM' && n.type !== 'BLOB') out.set('labels', labelsOf(n).sort().join()).set('trashed', String(trashed(n)));
  return out;
}

/**
 * Whether a change to a node reached Keep, told from the node before it, as
 * it was sent and as Keep has it now. Undefined when the change shows in no
 * field. One field is enough: Keep takes a node whole, and may correct a value.
 */
export function reached(before: RawNode, sent: RawNode, now: RawNode): boolean | undefined {
  const [was, wanted, is] = [contentOf(before), contentOf(sent), contentOf(now)];
  const changed = [...wanted.keys()].filter((key) => wanted.get(key) !== was.get(key));
  return changed.length ? changed.some((key) => is.get(key) !== was.get(key)) : undefined;
}

export interface Revert {
  /** What to change on the node as it is now. Empty when it is already as it was. */
  changes: Partial<RawNode>;
  /** The title or text written since the change, which going back would lose. */
  overwrites: { now: string; back: string }[];
  /** Fields changed again since, which keep their new value. Only the color: the others have two values, so changed again is back as before. */
  kept: string[];
}

/**
 * `after` is missing in entries of versions before 0.3.0: then everything that
 * is different from before goes back, and a title or text among it counts as
 * written since, because nothing tells whether it was. `hasLabel` says which
 * labels exist once the undo is done.
 */
export function revertNode(before: RawNode, after: RawNode | undefined, now: RawNode, hasLabel: (id: string) => boolean): Revert {
  const set = after ?? now;
  const out: Revert = { changes: {}, overwrites: [], kept: [] };
  for (const [key, empty] of Object.entries(fieldsOf(before)) as [Field, unknown][]) {
    const [was, made, is] = [before[key] ?? empty, set[key] ?? empty, now[key] ?? empty];
    if (was === made || is === was) continue;
    const written = key === 'title' || key === 'text';
    if (is !== made && !written) {
      out.kept.push(key);
      continue;
    }
    if (written && (is !== made || !after)) out.overwrites.push({ now: String(is), back: String(was) });
    (out.changes as Record<string, unknown>)[key] = was;
  }
  if (before.type === 'LIST_ITEM' || before.type === 'BLOB') return out;

  const [was, made, is] = [labelsOf(before), labelsOf(set), labelsOf(now)];
  const next = is.filter((id) => was.includes(id) || !made.includes(id));
  for (const id of was) if (!made.includes(id) && !next.includes(id) && hasLabel(id)) next.push(id);
  if ([...next].sort().join() !== [...is].sort().join()) out.changes.labelIds = next.map((labelId) => ({ labelId, deleted: EPOCH }));

  if (trashed(before) !== trashed(set) && trashed(now) !== trashed(before)) out.changes.timestamps = { trashed: before.timestamps?.trashed ?? EPOCH };
  return out;
}
