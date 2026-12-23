// Turn what the model wrote ("Compras", an id, a URL) into one note or item.
// Ambiguity is an error with candidates, never a guess.
import type { ItemView, NoteView } from '../protocol/model.ts';
import { fold, unspaced } from '../store/search.ts';
import { UserError } from './errors.ts';

const MAX_CANDIDATES = 8;
/** Items listed in an error, so a long checklist does not flood the answer. */
const MAX_ITEMS_LISTED = 50;

export const candidate = (v: NoteView) => ({ id: v.id, title: v.title || '(untitled)', kind: v.kind, updatedAt: v.updatedAt, archived: v.archived, trashed: v.trashed });

/**
 * Accepts an id, a serverId, a keep.google.com URL or a title. A part of a
 * title is enough when only one note has it, except with `exact`: what takes
 * a note away from the user (trash, delete, share) never works on a near miss.
 */
export function resolveNote(ref: string, views: Iterable<NoteView>, opts: { exact?: boolean } = {}): NoteView {
  const all = [...views];
  const raw = ref.trim();
  if (!raw) throw new UserError('invalid', 'Give a note id or title.');
  const fromUrl = raw.match(/keep\.google\.com\/.*#(?:NOTE|LIST)\/([^/?#\s]+)/)?.[1];
  const key = fromUrl ?? raw;
  const byId = all.find((v) => v.id === key || v.serverId === key);
  if (byId) return byId;

  const q = fold(raw);
  const exact = all.filter((v) => fold(v.title) === q);
  const pick = (list: NoteView[]) => {
    const active = list.filter((v) => !v.trashed);
    return active.length === 1 ? active[0] : list.length === 1 ? list[0] : undefined;
  };
  const one = pick(exact);
  if (one) return one;
  if (exact.length > 1) throw ambiguous(raw, exact);

  const partial = all.filter((v) => v.title && fold(v.title).includes(q));
  if (opts.exact && partial.length)
    throw new UserError('ambiguous', `No note is titled exactly "${raw}". Did the user mean one of these? Use its id.`, { candidates: partial.slice(0, MAX_CANDIDATES).map(candidate) });
  const onePartial = pick(partial);
  if (onePartial) return onePartial;
  if (partial.length > 1) throw ambiguous(raw, partial);
  throw new UserError('not_found', `No note matches "${raw}". Search with keep_search to find it.`);
}

function ambiguous(ref: string, list: NoteView[]) {
  return new UserError('ambiguous', `"${ref}" matches ${list.length} notes. Use one of these ids.`, {
    candidates: list.slice(0, MAX_CANDIDATES).map(candidate),
  });
}

const itemCandidate = (i: ItemView) => ({ id: i.id, text: i.text, checked: i.checked });

/** Whole words only: "milk" is in "Milk 2 L", not in "Buttermilk". Scripts without spaces match anywhere. */
function hasWords(text: string, words: string): boolean {
  for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1)) {
    const joins = (a: string | undefined, b: string | undefined) => !!a && !!b && LETTER.test(a) && LETTER.test(b) && !(unspaced(a) && unspaced(b));
    if (!joins(text[at - 1], words[0]) && !joins(words.at(-1), text[at + words.length])) return true;
  }
  return false;
}
const LETTER = /[\p{L}\p{N}\p{M}]/u;

/**
 * Accepts an item id or its text: the exact text first (accents and case do
 * not matter), then whole words of it when a single item has them. With
 * `exact` (removing items) those words are not enough.
 */
export function resolveItem(ref: string, note: NoteView, opts: { exact?: boolean } = {}): ItemView {
  const raw = ref.trim();
  const byId = note.items.find((i) => i.id === raw);
  if (byId) return byId;
  const q = fold(raw);
  const exact = note.items.filter((i) => fold(i.text).trim() === q);
  if (exact.length === 1) return exact[0]!;
  if (!exact.length) {
    const near = q ? note.items.filter((i) => hasWords(fold(i.text), q)) : [];
    if (near.length === 1 && !opts.exact) return near[0]!;
    const list = near.length ? near : note.items.filter((i) => q && fold(i.text).includes(q));
    if (list.length)
      throw new UserError('ambiguous', `No item is exactly "${raw}". Did the user mean one of these? Use its id.`, { candidates: list.slice(0, MAX_CANDIDATES).map(itemCandidate) });
    throw new UserError('not_found', `No item matches "${raw}" in "${note.title || 'the list'}".`, {
      items: note.items.slice(0, MAX_ITEMS_LISTED).map(itemCandidate),
      ...(note.items.length > MAX_ITEMS_LISTED ? { more: note.items.length - MAX_ITEMS_LISTED } : {}),
    });
  }
  throw new UserError('ambiguous', `"${raw}" matches ${exact.length} items. Use one of these ids.`, { candidates: exact.slice(0, MAX_CANDIDATES).map(itemCandidate) });
}
