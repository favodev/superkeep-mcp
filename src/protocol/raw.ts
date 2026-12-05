// Raw JSON shapes of the private notes/v1/changes protocol.
// Deliberately loose: every interface keeps an index signature so unknown fields
// survive a read-modify-write round trip untouched.

export type NodeType = 'NOTE' | 'LIST' | 'LIST_ITEM' | 'BLOB';

export interface RawTimestamps {
  kind?: string;
  created?: string;
  updated?: string;
  userEdited?: string;
  trashed?: string;
  deleted?: string;
  [key: string]: unknown;
}

export interface RawLabelRef {
  labelId: string;
  deleted?: string;
  [key: string]: unknown;
}

export interface RawBlob {
  kind?: string;
  type?: 'IMAGE' | 'DRAWING' | 'AUDIO' | string;
  mimetype?: string;
  byte_size?: number;
  width?: number;
  height?: number;
  length?: number;
  extracted_text?: string;
  extraction_status?: string;
  is_uploaded?: boolean;
  drawingInfo?: { drawingId?: string; snapshotData?: RawBlob; [key: string]: unknown };
  [key: string]: unknown;
}

export interface RawRole {
  email?: string;
  role?: 'O' | 'W' | string;
  type?: string;
  [key: string]: unknown;
}

export interface RawAnnotation {
  id?: string;
  context?: { webLink?: { url?: string; title?: string; provenanceUrl?: string; [key: string]: unknown }; [key: string]: unknown };
  topicCategory?: { category?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface RawNode {
  kind?: string;
  id: string;
  serverId?: string;
  parentId?: string;
  parentServerId?: string | null;
  type?: NodeType | string;
  timestamps?: RawTimestamps;
  title?: string;
  text?: string;
  checked?: boolean;
  sortValue?: string;
  superListItemId?: string | null;
  superListItemServerId?: string | null;
  color?: string;
  isPinned?: boolean;
  isArchived?: boolean;
  labelIds?: RawLabelRef[];
  blob?: RawBlob;
  annotationsGroup?: { kind?: string; annotations?: RawAnnotation[]; [key: string]: unknown };
  nodeSettings?: Record<string, unknown>;
  roleInfo?: RawRole[];
  shareState?: string;
  shareRequests?: { email: string; type: 'WR' | 'RM'; [key: string]: unknown }[];
  tasks?: { taskId: string; deleted?: boolean; [key: string]: unknown }[];
  baseNoteRevision?: string;
  lastModifierEmail?: string;
  [key: string]: unknown;
}

export interface RawLabel {
  mainId: string;
  name: string;
  timestamps?: RawTimestamps;
  lastMerged?: string;
  [key: string]: unknown;
}

export interface RawUserInfo {
  labels?: RawLabel[];
  settings?: { singleSettings?: Record<string, unknown>[] };
  [key: string]: unknown;
}

export interface WriteResult {
  id: string;
  status: string;
  [key: string]: unknown;
}

export interface ChangesResponse {
  kind?: string;
  fromVersion?: string;
  toVersion?: string;
  nodes?: RawNode[];
  userInfo?: RawUserInfo;
  writeResults?: WriteResult[];
  truncated?: boolean;
  incremental?: boolean;
  forceFullResync?: boolean;
  upgradeRecommended?: boolean;
  responseHeader?: Record<string, unknown>;
  error?: { code?: number; message?: string; status?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export const isTopLevel = (n: RawNode) => n.parentId === 'root';
