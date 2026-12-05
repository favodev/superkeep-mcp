// What the model sees of a note. Concise for lists of results (a target of
// < 5,000 tokens per typical search), detailed for keep_get. Field names are
// plain English, dates ISO, empty fields omitted.
import type { NoteView } from '../protocol/model.ts';
import type { KeepService } from '../services/keep.ts';

const EXCERPT_CHARS = 160;
export const NOTE_TEXT_CAP = 12_000;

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

export function detailed(v: NoteView, svc: KeepService, opts: { textCap?: number; include?: ReadonlySet<NotePart> | undefined } = {}) {
  const cap = opts.textCap ?? NOTE_TEXT_CAP;
  const text = v.text.length > cap ? v.text.slice(0, cap) : v.text;
  const want = (part: NotePart) => !opts.include || opts.include.has(part);
  const withAttachments = want('attachments') || want('ocr');
  return {
    id: v.id,
    title: v.title,
    kind: v.kind,
    ...(v.kind === 'note' && want('text') ? { text } : {}),
    ...(v.kind === 'note' && want('text') && v.text.length > cap ? { textTruncated: true, textLength: v.text.length } : {}),
    ...(v.kind === 'list' && want('items') ? { items: v.items.map((i) => ({ id: i.id, text: i.text, checked: i.checked, ...(i.indent ? { indent: 1 } : {}) })) } : {}),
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
            ...(a.ocrText && want('ocr') ? { ocrText: a.ocrText } : {}),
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
    ...(svc.isUntrusted(v) ? { untrusted: true, lastModifiedBy: v.lastModifiedBy } : {}),
    ...(v.url ? { url: v.url } : {}),
  };
}
