// Search filters and ordering over note views.
import type { NoteView } from '../protocol/model.ts';
import { fold, type SearchIndex } from '../store/search.ts';

export type HasFilter = 'image' | 'drawing' | 'audio' | 'attachment' | 'link' | 'reminder' | 'checked' | 'unchecked' | 'collaborators';

export interface SearchParams {
  query?: string | undefined;
  labels?: string[] | undefined;
  /** "all" (default): every label must be present; "any": at least one. */
  labelMatch?: 'all' | 'any' | undefined;
  noLabels?: boolean | undefined;
  color?: string[] | undefined;
  kind?: 'note' | 'list' | undefined;
  /** Keep's automatic category (FOOD, BOOKS, PLACES…), case-insensitive. */
  category?: string | undefined;
  pinned?: boolean | undefined;
  /** Default: archived notes are included. */
  archived?: boolean | undefined;
  /** Default false: the trash is excluded. */
  trashed?: boolean | undefined;
  has?: HasFilter[] | undefined;
  shared?: 'mine' | 'with_me' | 'any' | undefined;
  updatedAfter?: string | undefined;
  updatedBefore?: string | undefined;
  createdAfter?: string | undefined;
  createdBefore?: string | undefined;
  sort?: 'relevance' | 'updated' | 'created' | 'title' | undefined;
}

const hasCheck: Record<HasFilter, (v: NoteView) => boolean> = {
  image: (v) => v.attachments.some((a) => a.type === 'image'),
  drawing: (v) => v.attachments.some((a) => a.type === 'drawing'),
  audio: (v) => v.attachments.some((a) => a.type === 'audio'),
  attachment: (v) => v.attachments.length > 0,
  link: (v) => v.links.length > 0,
  reminder: (v) => !!v.reminder,
  checked: (v) => v.items.some((i) => i.checked),
  unchecked: (v) => v.items.some((i) => !i.checked),
  collaborators: (v) => v.shared,
};

const time = (iso: string | undefined) => (iso ? Date.parse(iso) : NaN);

export function matchesFilters(v: NoteView, p: SearchParams): boolean {
  if (p.trashed !== undefined ? v.trashed !== p.trashed : v.trashed) return false;
  if (p.archived !== undefined && v.archived !== p.archived) return false;
  if (p.pinned !== undefined && v.pinned !== p.pinned) return false;
  if (p.kind && v.kind !== p.kind) return false;
  if (p.category && v.category?.toUpperCase() !== p.category.toUpperCase()) return false;
  if (p.color?.length && !p.color.map((c) => c.toUpperCase()).includes(v.color)) return false;
  if (p.noLabels && v.labels.length) return false;
  if (p.labels?.length) {
    const mine = new Set(v.labels.map(fold));
    const wanted = p.labels.map(fold);
    const ok = p.labelMatch === 'any' ? wanted.some((l) => mine.has(l)) : wanted.every((l) => mine.has(l));
    if (!ok) return false;
  }
  if (p.has?.length && !p.has.every((h) => hasCheck[h](v))) return false;
  if (p.shared === 'mine' && !v.ownedByMe) return false;
  if (p.shared === 'with_me' && v.ownedByMe) return false;
  const updated = time(v.updatedAt);
  const created = time(v.createdAt);
  if (p.updatedAfter && !(updated >= Date.parse(p.updatedAfter))) return false;
  if (p.updatedBefore && !(updated < Date.parse(p.updatedBefore))) return false;
  if (p.createdAfter && !(created >= Date.parse(p.createdAfter))) return false;
  if (p.createdBefore && !(created < Date.parse(p.createdBefore))) return false;
  return true;
}

/** Filtered and ordered views. Relevance order needs a query; otherwise newest first. */
export function runSearch(views: Iterable<NoteView>, index: SearchIndex, p: SearchParams): NoteView[] {
  const byId = new Map<string, NoteView>();
  for (const v of views) byId.set(v.id, v);
  let ordered: NoteView[];
  if (p.query?.trim()) {
    ordered = index
      .search(p.query)
      .map((h) => byId.get(h.id))
      .filter((v): v is NoteView => !!v);
  } else {
    ordered = [...byId.values()];
  }
  const out = ordered.filter((v) => matchesFilters(v, p));
  const sort = p.sort ?? (p.query?.trim() ? 'relevance' : 'updated');
  if (sort === 'updated') out.sort((a, b) => (time(b.updatedAt) || 0) - (time(a.updatedAt) || 0));
  else if (sort === 'created') out.sort((a, b) => (time(b.createdAt) || 0) - (time(a.createdAt) || 0));
  else if (sort === 'title') out.sort((a, b) => fold(a.title).localeCompare(fold(b.title)));
  return out;
}
