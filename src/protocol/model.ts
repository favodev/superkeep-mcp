// Typed, read-only views over raw nodes: what the rest of the program (and the
// model) sees. Raw nodes stay the source of truth for writes.
import type { RawLabel, RawNode } from './raw.ts';
import { isSet, toIso } from './time.ts';

export type NoteKind = 'note' | 'list';
export type AttachmentType = 'image' | 'drawing' | 'audio' | 'unknown';

export interface ItemView {
  id: string;
  text: string;
  checked: boolean;
  /** Id of the item this one is indented under (one level only). */
  parentItemId: string | undefined;
  indent: 0 | 1;
}

export interface AttachmentView {
  id: string;
  type: AttachmentType;
  mimeType: string | undefined;
  ocrText: string | undefined;
  width: number | undefined;
  height: number | undefined;
  bytes: number | undefined;
  durationMs: number | undefined;
}

export interface CollaboratorView {
  email: string;
  role: 'owner' | 'writer' | 'unknown';
}

export interface NoteView {
  id: string;
  serverId: string | undefined;
  kind: NoteKind;
  title: string;
  /** Body of a text note ("" for lists). */
  text: string;
  /** Items of a list, in the order Keep shows them (parents followed by their children). */
  items: ItemView[];
  labelIds: string[];
  labels: string[];
  color: string;
  pinned: boolean;
  archived: boolean;
  trashed: boolean;
  createdAt: string | undefined;
  updatedAt: string | undefined;
  editedAt: string | undefined;
  trashedAt: string | undefined;
  attachments: AttachmentView[];
  links: { url: string; title: string | undefined }[];
  collaborators: CollaboratorView[];
  shared: boolean;
  ownedByMe: boolean;
  lastModifiedBy: string | undefined;
  reminder: { taskId: string } | undefined;
  category: string | undefined;
  revision: string | undefined;
  url: string | undefined;
}

export const COLORS = ['DEFAULT', 'RED', 'ORANGE', 'YELLOW', 'GREEN', 'TEAL', 'BLUE', 'CERULEAN', 'PURPLE', 'PINK', 'BROWN', 'GRAY'] as const;
export type KeepColor = (typeof COLORS)[number];

/** Compare sortValues (decimal strings, possibly beyond 2^53): higher first. */
export function bySortValueDesc(a: { sortValue?: string | undefined }, b: { sortValue?: string | undefined }): number {
  const x = toBig(a.sortValue);
  const y = toBig(b.sortValue);
  return x === y ? 0 : x > y ? -1 : 1;
}

export function toBig(v: string | undefined): bigint {
  try {
    return v ? BigInt(v) : 0n;
  } catch {
    return 0n;
  }
}

/** Index of children by parent id, built in one pass. */
export function childIndex(nodes: Iterable<RawNode>): Map<string, RawNode[]> {
  const index = new Map<string, RawNode[]>();
  for (const node of nodes) {
    if (!node.parentId || node.parentId === 'root') continue;
    const list = index.get(node.parentId);
    if (list) list.push(node);
    else index.set(node.parentId, [node]);
  }
  return index;
}

/** The id of the item this one is indented under, when that item is in the list (`ids`). */
export function nestedUnder(item: RawNode, ids: ReadonlySet<string>): string | undefined {
  return item.superListItemId && ids.has(item.superListItemId) ? item.superListItemId : undefined;
}

/** List items in display order: top-level items by sortValue, each followed by its children. */
export function orderItems(items: RawNode[]): RawNode[] {
  const ids = new Set(items.map((i) => i.id));
  const isChild = (i: RawNode) => !!nestedUnder(i, ids);
  const roots = items.filter((i) => !isChild(i)).sort(bySortValueDesc);
  const kids = new Map<string, RawNode[]>();
  for (const i of items) {
    if (!isChild(i)) continue;
    const list = kids.get(i.superListItemId!) ?? [];
    list.push(i);
    kids.set(i.superListItemId!, list);
  }
  const out: RawNode[] = [];
  for (const root of roots) {
    out.push(root);
    for (const child of (kids.get(root.id) ?? []).sort(bySortValueDesc)) out.push(child);
  }
  if (out.length < items.length) {
    // Nested two levels, which Keep does not show: never leave an item of the user out of sight.
    const shown = new Set(out);
    out.push(...items.filter((i) => !shown.has(i)).sort(bySortValueDesc));
  }
  return out;
}

function attachmentType(t: string | undefined): AttachmentType {
  return t === 'IMAGE' ? 'image' : t === 'DRAWING' ? 'drawing' : t === 'AUDIO' ? 'audio' : 'unknown';
}

export function noteUrl(node: RawNode): string | undefined {
  if (!node.serverId) return undefined;
  return `https://keep.google.com/#${node.type === 'LIST' ? 'LIST' : 'NOTE'}/${node.serverId}`;
}

export function toNoteView(node: RawNode, children: RawNode[], labels: Map<string, RawLabel>, accountEmail: string): NoteView {
  const kind: NoteKind = node.type === 'LIST' ? 'list' : 'note';
  const listItems = children.filter((c) => c.type === 'LIST_ITEM');
  const blobs = children.filter((c) => c.type === 'BLOB');
  const ordered = orderItems(listItems);
  const ids = new Set(ordered.map((i) => i.id));

  const labelIds = (node.labelIds ?? []).filter((l) => l?.labelId && !isSet(l.deleted)).map((l) => l.labelId);
  const roles = node.roleInfo ?? [];
  const owner = roles.find((r) => r.role === 'O')?.email;
  const me = accountEmail.toLowerCase();

  return {
    id: node.id,
    serverId: node.serverId,
    kind,
    title: node.title ?? '',
    text: kind === 'note' ? ordered.map((i) => i.text ?? '').join('\n') : '',
    items:
      kind === 'list'
        ? ordered.map((i) => {
            const parent = i.superListItemId && ids.has(i.superListItemId) ? i.superListItemId : undefined;
            return { id: i.id, text: i.text ?? '', checked: i.checked === true, parentItemId: parent, indent: parent ? 1 : 0 };
          })
        : [],
    labelIds,
    labels: labelIds.map((id) => labels.get(id)?.name).filter((n): n is string => !!n),
    color: (node.color ?? 'DEFAULT').toUpperCase(),
    pinned: node.isPinned === true,
    archived: node.isArchived === true,
    trashed: isSet(node.timestamps?.trashed),
    createdAt: toIso(node.timestamps?.created),
    updatedAt: toIso(node.timestamps?.updated),
    editedAt: toIso(node.timestamps?.userEdited),
    trashedAt: toIso(node.timestamps?.trashed),
    attachments: blobs.map((b) => {
      const blob = b.blob ?? {};
      const type = attachmentType(blob.type);
      const snapshot = blob.drawingInfo?.snapshotData;
      const ocr = blob.extracted_text ?? snapshot?.extracted_text;
      return {
        id: b.id,
        type,
        mimeType: type === 'drawing' ? (snapshot?.mimetype ?? 'image/png') : blob.mimetype,
        ocrText: ocr && ocr.trim() ? ocr : undefined,
        width: blob.width ?? snapshot?.width,
        height: blob.height ?? snapshot?.height,
        bytes: blob.byte_size ?? snapshot?.byte_size,
        durationMs: blob.length,
      };
    }),
    links: (node.annotationsGroup?.annotations ?? [])
      .map((a) => a.context?.webLink)
      .filter((w): w is NonNullable<typeof w> => !!w?.url)
      .map((w) => ({ url: w.url!, title: w.title || undefined })),
    collaborators: roles
      .filter((r) => r.email)
      .map((r) => ({ email: r.email!, role: r.role === 'O' ? 'owner' : r.role === 'W' ? 'writer' : 'unknown' })),
    shared: roles.length > 1,
    ownedByMe: !owner || owner.toLowerCase() === me,
    lastModifiedBy: node.lastModifierEmail || undefined,
    reminder: (() => {
      const task = (node.tasks ?? []).find((t) => t.taskId && !t.deleted);
      return task ? { taskId: task.taskId } : undefined;
    })(),
    category: (node.annotationsGroup?.annotations ?? []).map((a) => a.topicCategory?.category).find((c): c is string => !!c),
    revision: node.baseNoteRevision,
    url: noteUrl(node),
  };
}
