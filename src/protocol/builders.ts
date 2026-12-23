// Build raw nodes for writes. New nodes follow the shapes Keep accepts;
// edits always start from the newest server copy (Keep keeps the last write).
import { newLabelId, newNodeId } from './ids.ts';
import type { RawLabel, RawNode } from './raw.ts';
import { EPOCH, keepTime } from './time.ts';

const NODE_SETTINGS = { newListItemPlacement: 'BOTTOM', graveyardState: 'COLLAPSED', checkedListItemsPolicy: 'GRAVEYARD' };

export function newTopLevel(
  type: 'NOTE' | 'LIST',
  fields: { title: string; sortValue: string; color?: string; labelIds?: string[]; pinned?: boolean; archived?: boolean },
): RawNode {
  const now = keepTime();
  return {
    kind: 'notes#node',
    id: newNodeId(),
    type,
    parentId: 'root',
    sortValue: fields.sortValue,
    text: '',
    timestamps: { kind: 'notes#timestamps', created: now, updated: now, userEdited: now, trashed: EPOCH },
    nodeSettings: { ...NODE_SETTINGS },
    annotationsGroup: { kind: 'notes#annotationsGroup' },
    color: fields.color ?? 'DEFAULT',
    isArchived: fields.archived ?? false,
    isPinned: fields.pinned ?? false,
    title: fields.title,
    ...(fields.labelIds?.length ? { labelIds: fields.labelIds.map((labelId) => ({ labelId, deleted: EPOCH })) } : {}),
    collaborators: [],
  };
}

export function newItem(
  parent: RawNode,
  text: string,
  opts: { sortValue: string; checked?: boolean; superListItemId?: string | null },
): RawNode {
  const now = keepTime();
  return {
    kind: 'notes#node',
    id: newNodeId(),
    type: 'LIST_ITEM',
    parentId: parent.id,
    parentServerId: parent.serverId ?? null,
    superListItemId: opts.superListItemId ?? null,
    checked: opts.checked ?? false,
    sortValue: opts.sortValue,
    text,
    timestamps: { kind: 'notes#timestamps', created: now, updated: now },
    nodeSettings: { ...NODE_SETTINGS },
    annotationsGroup: { kind: 'notes#annotationsGroup' },
  };
}

/**
 * An image attachment, before its bytes are uploaded (verified 2026-12-05):
 * Keep gives it a serverId, then api.uploadMedia sends the bytes, then Keep
 * reads the text in it. The note must already have a serverId.
 */
export function newImageBlob(parent: RawNode, image: { mimetype: string; width: number; height: number; byteSize: number }): RawNode {
  const now = keepTime();
  return {
    kind: 'notes#node',
    id: newNodeId(),
    type: 'BLOB',
    parentId: parent.id,
    parentServerId: parent.serverId ?? null,
    timestamps: { kind: 'notes#timestamps', created: now, updated: now, trashed: EPOCH },
    blob: { kind: 'notes#blob', type: 'IMAGE', mimetype: image.mimetype, width: image.width, height: image.height, byte_size: image.byteSize, extraction_status: 'PROCESSING_REQUESTED' },
  };
}

export function newLabel(name: string): RawLabel {
  const now = keepTime();
  return { mainId: newLabelId(), name, timestamps: { kind: 'notes#timestamps', created: now, updated: now }, lastMerged: EPOCH };
}

/**
 * Clone a server node, apply `changes`, bump timestamps.updated (and userEdited
 * for user-visible edits). Unknown fields survive. Never pass a stale copy.
 */
export function patch(serverNode: RawNode, changes: Partial<RawNode>, opts: { userEdited?: boolean } = {}): RawNode {
  const copy = structuredClone(serverNode);
  // Share requests are one-time orders: one Keep echoed back must never be sent again.
  delete copy.shareRequests;
  // Keep adds the server id of the parent to nested items: the old one must not go along with a new parent.
  if ('superListItemId' in changes) delete copy.superListItemServerId;
  const timestamps = { ...serverNode.timestamps, ...(changes.timestamps ?? {}) };
  Object.assign(copy, structuredClone(changes));
  const now = keepTime();
  copy.timestamps = { ...timestamps, updated: now, ...(opts.userEdited ? { userEdited: now } : {}) };
  // Labels on a note must be sent with their `deleted` sentinel.
  if (copy.labelIds) copy.labelIds = copy.labelIds.map((l) => ({ ...l, deleted: l.deleted ?? EPOCH }));
  return copy;
}

/** Deletes a node for good: a list item, an attachment, or a whole note. */
export const deleteForeverPatch = (n: RawNode) => patch(n, { timestamps: { ...n.timestamps, deleted: keepTime() } });
