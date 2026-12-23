// What the model sees of a note. Concise for lists of results (a target of
// < 5,000 tokens per typical search), detailed for keep_get. Field names are
// plain English, dates ISO, empty fields omitted.
import type { NoteView } from '../protocol/model.ts';
import type { KeepService } from '../services/keep.ts';

const EXCERPT_CHARS = 160;
export const NOTE_TEXT_CAP = 12_000;
/** Characters of checklist items (as JSON) one note may take: about 400 short items. */
export const NOTE_ITEMS_CAP = 40_000;
/** Text read from one image. keep_get_attachment has all of it. */
const OCR_CAP = 4_000;
/** After a change, a list longer than this shows only the items that changed. */
const SHORT_LIST = 40;

function excerpt(v: NoteView): string {
  if (v.kind === 'list') {
    const open = v.items.filter((i) => !i.checked);
    const done = v.items.filter((i) => i.checked);
    const parts = [...open.map((i) => `☐ ${i.text}`), ...done.map((i) => `☑ ${i.text}`)];
    let out = '';
    let shown = 0;
    for (const p of parts) {
      if ((out + p).length > EXCERPT_CHARS) break;
      out += (out ? ' · ' : '') + p;
      shown++;
    }
    return shown < parts.length ? `${out} … (+${parts.length - shown})` : out;
  }
  const text = v.text.replace(/\s+/g, ' ').trim() || v.attachments.map((a) => a.ocrText ?? '').join(' ').replace(/\s+/g, ' ').trim();
  return text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}…` : text;
}

const color = (v: NoteView) => (v.color === 'DEFAULT' ? undefined : v.color.toLowerCase());

export function concise(v: NoteView, svc: KeepService) {
  return {
    id: v.id,
    title: v.title,
    kind: v.kind,
    excerpt: excerpt(v),
    ...(v.labels.length ? { labels: v.labels } : {}),
    ...(color(v) ? { color: color(v) } : {}),
    ...(v.pinned ? { pinned: true } : {}),
    ...(v.archived ? { archived: true } : {}),
    ...(v.trashed ? { trashed: true } : {}),
    ...(v.updatedAt ? { updatedAt: v.updatedAt } : {}),
    ...(v.attachments.length ? { attachments: v.attachments.length } : {}),
    ...(v.reminder ? { hasReminder: true } : {}),
    ...(v.shared ? { shared: true } : {}),
    ...(!v.ownedByMe ? { ownedByMe: false } : {}),
    ...(svc.isUntrusted(v) ? { untrusted: true } : {}),
  };
}

/** Optional parts of a detailed note (keep_get `include`). The basics always come. */
export const NOTE_PARTS = ['text', 'items', 'attachments', 'ocr', 'links', 'collaborators'] as const;
export type NotePart = (typeof NOTE_PARTS)[number];

/**
 * The part of a text that fits, starting at `from`, never cutting a character
 * in two (emoji take two units). `next` is where the rest starts, when there is more.
 */
export function textWindow(text: string, from: number, cap: number): { text: string; from: number; next: number | undefined } {
  const paired = (at: number) => at > 0 && at < text.length && (text.charCodeAt(at - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(at) & 0xfc00) === 0xdc00;
  let start = Math.min(Math.max(0, Math.trunc(from)), text.length);
  if (paired(start)) start--;
  let end = Math.min(text.length, start + Math.max(1, cap));
  if (paired(end)) end--;
  return { text: text.slice(start, end), from: start, next: end < text.length ? end : undefined };
}

const item = (i: NoteView['items'][number]) => ({ id: i.id, text: i.text, checked: i.checked, ...(i.indent ? { indent: 1 } : {}) });

/** The items that fit, starting at `from`, at least one. `next` is the first one left out. */
export function itemWindow(v: NoteView, from: number, cap: number) {
  const start = Math.min(Math.max(0, from), v.items.length);
  const items: ReturnType<typeof item>[] = [];
  let size = 0;
  for (const i of v.items.slice(start)) {
    const one = item(i);
    size += JSON.stringify(one).length + 1;
    if (items.length && size > cap) break;
    items.push(one);
  }
  const next = start + items.length;
  return { items, from: start, next: next < v.items.length ? next : undefined };
}

/** The items of a list: all of them, a part (a long list comes in parts, like a long text), or only the ones a change wrote. */
function itemsPart(v: NoteView, opts: DetailOptions) {
  if (opts.written && v.items.length > SHORT_LIST) {
    const changed = v.items.filter((i) => opts.written!.has(i.id));
    const shown = itemWindow({ ...v, items: changed }, 0, NOTE_ITEMS_CAP / 4).items;
    if (!changed.length) return { items: [], itemsTotal: v.items.length, itemsShown: 'none of them changed; keep_get has the whole list' };
    const which = shown.length < changed.length ? `the first ${shown.length} of the ${changed.length} that changed` : 'only the ones that changed';
    return { items: shown, itemsTotal: v.items.length, itemsShown: `${which}; keep_get has the whole list` };
  }
  const shown = itemWindow(v, opts.itemsFrom ?? 0, opts.itemsCap ?? NOTE_ITEMS_CAP);
  return {
    items: shown.items,
    ...(shown.from > 0 ? { itemsFrom: shown.from } : {}),
    ...(shown.next !== undefined ? { itemsTruncated: true, itemsTotal: v.items.length, itemsNext: shown.next } : {}),
  };
}

/** The result shows the note's text or items to the end, so the model has read them. */
export const isWhole = (shown: object): boolean => ('text' in shown || 'items' in shown) && !['textTruncated', 'itemsTruncated', 'itemsShown'].some((cut) => cut in shown);

export interface DetailOptions {
  textCap?: number;
  textFrom?: number | undefined;
  itemsCap?: number;
  itemsFrom?: number | undefined;
  include?: ReadonlySet<NotePart> | undefined;
  /** After a change: the ids it wrote. */
  written?: ReadonlySet<string> | undefined;
}

export function detailed(v: NoteView, svc: KeepService, opts: DetailOptions = {}) {
  const cap = opts.textCap ?? NOTE_TEXT_CAP;
  const shown = textWindow(v.text, opts.textFrom ?? 0, cap);
  const want = (part: NotePart) => !opts.include || opts.include.has(part);
  const withAttachments = want('attachments') || want('ocr');
  return {
    id: v.id,
    title: v.title,
    kind: v.kind,
    ...(v.kind === 'note' && want('text') ? { text: shown.text } : {}),
    // A long text comes in parts: textNext is the text_from of the next keep_get.
    ...(v.kind === 'note' && want('text') && shown.from > 0 ? { textFrom: shown.from } : {}),
    ...(v.kind === 'note' && want('text') && shown.next !== undefined ? { textTruncated: true, textLength: v.text.length, textNext: shown.next } : {}),
    ...(v.kind === 'list' && want('items') ? itemsPart(v, opts) : {}),
    labels: v.labels,
    color: v.color.toLowerCase(),
    pinned: v.pinned,
    archived: v.archived,
    trashed: v.trashed,
    ...(v.createdAt ? { createdAt: v.createdAt } : {}),
    ...(v.updatedAt ? { updatedAt: v.updatedAt } : {}),
    ...(v.trashedAt ? { trashedAt: v.trashedAt } : {}),
    ...(v.attachments.length && withAttachments
      ? {
          attachments: v.attachments.map((a) => ({
            id: a.id,
            type: a.type,
            ...(a.mimeType ? { mimeType: a.mimeType } : {}),
            ...(a.ocrText && want('ocr') ? { ocrText: a.ocrText.slice(0, OCR_CAP), ...(a.ocrText.length > OCR_CAP ? { ocrTruncated: true } : {}) } : {}),
            ...(a.width ? { width: a.width, height: a.height } : {}),
            ...(a.durationMs ? { durationSeconds: Math.round(a.durationMs / 100) / 10 } : {}),
          })),
        }
      : {}),
    ...(v.links.length && want('links') ? { links: v.links.map((l) => ({ url: l.url, ...(l.title ? { title: l.title } : {}) })) } : {}),
    ...(v.collaborators.length && want('collaborators') ? { collaborators: v.collaborators } : {}),
    ...(v.reminder ? { reminder: { googleTasksId: v.reminder.taskId } } : {}),
    ...(v.category ? { category: v.category } : {}),
    ownedByMe: v.ownedByMe,
    ...(svc.isUntrusted(v) ? { untrusted: true, ...(v.lastModifiedBy && v.lastModifiedBy.toLowerCase() !== svc.email.toLowerCase() ? { lastModifiedBy: v.lastModifiedBy } : {}) } : {}),
    ...(v.url ? { url: v.url } : {}),
  };
}
