// In-memory full-text index over notes: accent-insensitive ("canción" finds
// "cancion"), case-insensitive, prefix and fuzzy matching. Covers titles,
// bodies, list items, label names, OCR text of images and drawings, and links.
import MiniSearch from 'minisearch';
import type { NoteView } from '../protocol/model.ts';

interface Doc {
  id: string;
  title: string;
  body: string;
  labels: string;
  ocr: string;
  links: string;
}

const ASCII = /^[\x00-\x7f]*$/;

/** Lowercase and strip diacritics (NFD). "ñ" folds to "n" too, which is fine for search. */
export function fold(text: string): string {
  // Most words are plain ASCII: nothing to strip, and NFD would leave them as they are.
  if (ASCII.test(text)) return text.toLowerCase();
  return text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

// Words repeat a lot, so indexing a big account folds the same few thousand
// words millions of times. Remember them, within a bound.
const folded = new Map<string, string | null>();
function foldTerm(term: string): string | null {
  let out = folded.get(term);
  if (out === undefined) {
    if (folded.size >= 50_000) folded.clear();
    const f = fold(term);
    out = f.length ? f : null;
    folded.set(term, out);
  }
  return out;
}

const toDoc = (v: NoteView): Doc => ({
  id: v.id,
  title: v.title,
  body: v.kind === 'list' ? v.items.map((i) => i.text).join('\n') : v.text,
  labels: v.labels.join(' '),
  ocr: v.attachments.map((a) => a.ocrText ?? '').join('\n'),
  links: v.links.map((l) => `${l.url} ${l.title ?? ''}`).join('\n'),
});

export interface SearchHit {
  id: string;
  score: number;
}

export class SearchIndex {
  #index = SearchIndex.#create();
  #size = 0;

  static #create() {
    return new MiniSearch<Doc>({
      fields: ['title', 'body', 'labels', 'ocr', 'links'],
      storeFields: [],
      processTerm: foldTerm,
      searchOptions: {
        boost: { title: 3, labels: 2, body: 1, ocr: 0.8, links: 0.5 },
        prefix: true,
        fuzzy: (term) => (term.length >= 5 ? 0.2 : false),
        combineWith: 'AND',
      },
    });
  }

  get size() {
    return this.#size;
  }

  rebuild(views: Iterable<NoteView>): void {
    this.#index = SearchIndex.#create();
    const docs = [...views].map(toDoc);
    this.#index.addAll(docs);
    this.#size = docs.length;
  }

  upsert(view: NoteView): void {
    const doc = toDoc(view);
    if (this.#index.has(doc.id)) this.#index.replace(doc);
    else {
      this.#index.add(doc);
      this.#size++;
    }
  }

  remove(id: string): void {
    if (!this.#index.has(id)) return;
    this.#index.discard(id);
    this.#size--;
  }

  /** Ids ranked by relevance. All words must match (AND); falls back to OR if nothing does. */
  search(query: string): SearchHit[] {
    const q = query.trim();
    if (!q) return [];
    let hits = this.#index.search(q);
    if (!hits.length) hits = this.#index.search(q, { combineWith: 'OR' });
    return hits.map((h) => ({ id: String(h.id), score: h.score }));
  }
}
