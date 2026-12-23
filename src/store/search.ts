// In-memory full-text index over notes: accent-insensitive ("canción" finds
// "cancion"), case-insensitive, prefix and fuzzy matching. Covers titles,
// bodies, list items, label names, OCR text of images and drawings, and links.
// Chinese, Japanese and Thai do not put spaces between words, so their text is
// indexed by pairs of characters.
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

/**
 * Accents of Latin, Greek and Cyrillic letters, and the vowel points Arabic and
 * Hebrew usually leave out. Not every combining mark: in Japanese (ハ, バ),
 * Hindi or Thai they make another letter, so another word.
 */
const ACCENTS = /[\u0300-\u036f\u0591-\u05c7\u064b-\u0652\u0670]+/g;

/** Lowercase, without accents. "ñ" folds to "n" too, which is fine for search. */
export function fold(text: string): string {
  // Most words are plain ASCII: nothing to strip.
  if (ASCII.test(text)) return text.toLowerCase();
  return text.normalize('NFD').replace(ACCENTS, '').normalize('NFC').toLowerCase();
}

/** Runs of scripts written without spaces between words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;
/** True when the text has a character of those scripts. */
export const unspaced = (text: string): boolean => text.search(UNSPACED) !== -1;
const SEPARATORS = /[\n\r\p{Z}\p{P}\p{Cc}]+/u;

/**
 * The words of a text. A run of an unspaced script becomes its pairs of
 * characters: "牛乳を" is 牛乳, 乳を. The index also takes the last character
 * alone, so a query of one character finds it anywhere (as a prefix).
 */
function words(text: string, indexing: boolean): string[] {
  const plain = ASCII.test(text);
  const out: string[] = [];
  for (const token of (plain ? text : text.normalize('NFC')).split(SEPARATORS)) {
    if (!token) continue;
    if (plain || !token.match(UNSPACED)) {
      out.push(token);
      continue;
    }
    for (const rest of token.split(UNSPACED)) if (rest) out.push(rest);
    for (const [run] of token.matchAll(UNSPACED)) {
      const chars = [...run];
      for (let k = 0; k + 1 < chars.length; k++) out.push(chars[k]! + chars[k + 1]!);
      if (indexing || chars.length === 1) out.push(chars[chars.length - 1]!);
    }
  }
  return out;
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

/**
 * When one word of the query is enough, a word of one or two letters has to be
 * there whole: as the start of a word, the "to" of "house to-dos" finds
 * tomatoes. One character of an unspaced script does say something.
 */
const ANY_WORD = { combineWith: 'OR', prefix: (term: string) => term.length > 2 || unspaced(term) } as const;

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
      tokenize: (text) => words(text, true),
      processTerm: foldTerm,
      searchOptions: {
        tokenize: (text) => words(text, false),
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

  /** Ids ranked by relevance. All words must match, unless `some`: then any of them. */
  search(query: string, some = false): SearchHit[] {
    const q = query.trim();
    if (!q) return [];
    return this.#index.search(q, some ? ANY_WORD : undefined).map((h) => ({ id: String(h.id), score: h.score }));
  }
}
