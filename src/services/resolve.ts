// Turn what the model wrote ("Compras", an id, a URL) into one note or item.
// Ambiguity is an error with candidates, never a guess.
import type { ItemView, NoteView } from '../protocol/model.ts';
import { fold } from '../store/search.ts';
import { UserError } from './errors.ts';

const MAX_CANDIDATES = 8;

export const candidate = (v: NoteView) => ({ id: v.id, title: v.title || '(untitled)', kind: v.kind, updatedAt: v.updatedAt, archived: v.archived, trashed: v.trashed });

/** Accepts an id, a serverId, a keep.google.com URL or a title. */
export function resolveNote(ref: string, views: Iterable<NoteView>): NoteView {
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

/** Accepts an item id or its text (exact first, then contained, accent-insensitive). */
export function resolveItem(ref: string, note: NoteView): ItemView {
  const raw = ref.trim();
  const byId = note.items.find((i) => i.id === raw);
  if (byId) return byId;
  const q = fold(raw);
  const exact = note.items.filter((i) => fold(i.text) === q);
  if (exact.length === 1) return exact[0]!;
  const list = exact.length ? exact : note.items.filter((i) => fold(i.text).includes(q));
  if (list.length === 1) return list[0]!;
  if (!list.length) throw new UserError('not_found', `No item matches "${raw}" in "${note.title || 'the list'}".`, { items: note.items.map((i) => ({ id: i.id, text: i.text, checked: i.checked })) });
  throw new UserError('ambiguous', `"${raw}" matches ${list.length} items. Use one of these ids.`, {
    candidates: list.slice(0, MAX_CANDIDATES).map((i) => ({ id: i.id, text: i.text, checked: i.checked })),
  });
}
