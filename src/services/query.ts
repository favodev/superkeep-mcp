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

/**
 * A date filter as a moment. A date without a time ("2026-12-07") is that day
 * on this computer, which is what the user means; ISO parsing would take it in
 * UTC and be hours off. NaN when it is not a date.
 */
export function moment(text: string): number {
  const day = text.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!day) return Date.parse(text);
  const [y, m, d] = [Number(day[1]), Number(day[2]), Number(day[3])];
  const at = new Date(y, m - 1, d);
  return at.getMonth() === m - 1 && at.getDate() === d ? at.getTime() : NaN;
}

export function matchesFilters(v: NoteView, p: SearchParams): boolean {
  if (p.trashed !== undefined ? v.trashed !== p.trashed : v.trashed) return false;
  if (p.archived !== undefined && v.archived !== p.archived) return false;
  if (p.pinned !== undefined && v.pinned !== p.pinned) return false;
  if (p.kind && v.kind !== p.kind) return false;
  if (p.category && v.category?.toUpperCase() !== p.category.toUpperCase()) return false;
  if (p.color?.length && !p.color.map((c) => c.toUpperCase()).includes(v.color)) return false;
  if (p.noLabels && v.labels.length) return false;
  if (p.labels?.length) {
    const mine = new Set(v.labels.map((l) => fold(l.trim())));
    const wanted = p.labels.map((l) => fold(l.trim()));
    const ok = p.labelMatch === 'any' ? wanted.some((l) => mine.has(l)) : wanted.every((l) => mine.has(l));
    if (!ok) return false;
  }
  if (p.has?.length && !p.has.every((h) => hasCheck[h](v))) return false;
  if (p.shared === 'mine' && !v.ownedByMe) return false;
  if (p.shared === 'with_me' && v.ownedByMe) return false;
  const updated = time(v.updatedAt);
  const created = time(v.createdAt);
  if (p.updatedAfter && !(updated >= moment(p.updatedAfter))) return false;
  if (p.updatedBefore && !(updated < moment(p.updatedBefore))) return false;
  if (p.createdAfter && !(created >= moment(p.createdAfter))) return false;
  if (p.createdBefore && !(created < moment(p.createdBefore))) return false;
  return true;
}

export interface SearchResult {
  notes: NoteView[];
  /** No note has every word of the query: these have some of them. */
  partial: boolean;
  /** When none was found with every word: how many have them all, but the filters (or the trash) leave out. */
  leftOut: number;
}

/** Filtered and ordered views. Relevance order needs a query; otherwise newest first. */
export function runSearch(views: Iterable<NoteView>, index: SearchIndex, p: SearchParams): SearchResult {
  const byId = new Map<string, NoteView>();
  for (const v of views) byId.set(v.id, v);
  const matching = (some: boolean) =>
    index
      .search(p.query!, some)
      .map((h) => byId.get(h.id))
      .filter((v): v is NoteView => !!v);
  let out: NoteView[];
  let partial = false;
  let leftOut = 0;
  if (p.query?.trim()) {
    const all = matching(false);
    out = all.filter((v) => matchesFilters(v, p));
    if (!out.length) {
      leftOut = all.length;
      out = matching(true).filter((v) => matchesFilters(v, p));
      partial = out.length > 0;
    }
  } else {
    out = [...byId.values()].filter((v) => matchesFilters(v, p));
  }
  const sort = p.sort ?? (p.query?.trim() ? 'relevance' : 'updated');
  if (sort === 'updated') out.sort((a, b) => (time(b.updatedAt) || 0) - (time(a.updatedAt) || 0));
  else if (sort === 'created') out.sort((a, b) => (time(b.createdAt) || 0) - (time(a.createdAt) || 0));
  else if (sort === 'title') out.sort((a, b) => fold(a.title).localeCompare(fold(b.title)));
  return { notes: out, partial, leftOut };
}
