// KeepService: everything the MCP tools and the CLI can do with one account.
//
// Every write follows one rule (the server keeps the last write, no conflicts):
//   lock → incremental sync → build the change on the NEWEST copy, only the
//   requested fields → write → incremental sync again → compare with what was
//   asked → journal (for undo) → save the encrypted cache.
// Differences between what was asked and what Keep kept come back as warnings,
// so the model is never told "done" when Google silently ignored a change.
//
// A change that needs the user's yes asks one question (#confirm), built inside
// the lock from the newest copy. The yes counts only for the preview it was
// given for: if the notes moved on, the question is asked again.
import { createHash, randomBytes } from 'node:crypto';
import {
  COLORS,
  KeepHttpError,
  deleteForeverPatch,
  newImageBlob,
  newItem,
  newLabel,
  newTopLevel,
  orderItems,
  patch,
  planSortValues,
  topNoteSortValue,
  type NoteView,
  type Placement,
  type RawLabel,
  type RawNode,
  type SyncEngine,
  type WriteOutcome,
} from '../protocol/index.ts';
import { sizedMediaLink, type MediaSize, type RevisionPage } from '../protocol/api.ts';
import type { RawBlob } from '../protocol/raw.ts';
import { scrubSecrets } from '../auth/secrets.ts';
import { EPOCH, isSet, keepTime } from '../protocol/time.ts';
import type { Confirmed } from '../safety/confirm.ts';
import type { Policy } from '../safety/policy.ts';
import type { Journal, JournalEntry } from '../store/journal.ts';
import { fold } from '../store/search.ts';
import type { SnapshotStore } from '../store/snapshot.ts';
import { UserError, needsSignIn, requireConfirm } from './errors.ts';
import type { ExportSource } from './export.ts';
import type { ImageFile } from './image.ts';
import { runSearch, type SearchParams } from './query.ts';
import { candidate, resolveItem, resolveNote } from './resolve.ts';
import { versionFromHtml, type VersionContent } from './revision-html.ts';
import { applyTextChange, type TextChange } from './text.ts';
import { ViewCache } from './views.ts';

export interface MediaClient {
  mediaLink(noteServerId: string, blobServerId: string, drawingId?: string): Promise<string>;
  download(link: string, maxBytes?: number): Promise<{ bytes: Buffer; contentType: string }>;
  uploadMedia?(noteServerId: string, blobServerId: string, bytes: Buffer, mimetype: string): Promise<RawBlob | undefined>;
  revisions?(noteServerId: string, opts?: { pageSize?: number; fromRevision?: string }): Promise<RevisionPage>;
  revisionHtml?(noteServerId: string, revision: string): Promise<string>;
}

export interface VersionInfo {
  revision: string;
  at: string | undefined;
  /** Names of the people whose edits make up this version. */
  by: string[];
}

export interface KeepServiceDeps {
  email: string;
  engine: SyncEngine;
  policy: Policy;
  media?: MediaClient | undefined;
  snapshot?: SnapshotStore | undefined;
  journal?: Journal | undefined;
  now?: () => number;
}

export interface MutationResult {
  journalId: string | undefined;
  summary: string;
  notes: NoteView[];
  warnings: string[];
  details?: Record<string, unknown> | undefined;
}

export interface NewItemInput {
  text: string;
  checked?: boolean | undefined;
  indent?: boolean | undefined;
}

export interface CreateInput {
  kind: 'note' | 'list';
  title?: string | undefined;
  text?: string | undefined;
  items?: NewItemInput[] | undefined;
  labels?: string[] | undefined;
  createMissingLabels?: boolean | undefined;
  color?: string | undefined;
  pinned?: boolean | undefined;
  archived?: boolean | undefined;
  idempotencyKey?: string | undefined;
}

export interface UpdateInput {
  /** Convert: "list" turns each line into an item, "note" joins the items as lines. */
  kind?: 'note' | 'list' | undefined;
  title?: string | undefined;
  text?: TextChange | undefined;
  color?: string | undefined;
  pinned?: boolean | undefined;
  archived?: boolean | undefined;
  trashed?: boolean | undefined;
  labels?: { add?: string[] | undefined; remove?: string[] | undefined; set?: string[] | undefined } | undefined;
  createMissingLabels?: boolean | undefined;
}

export type ItemPlacementInput = 'top' | 'bottom' | { after: string } | { before: string };

export interface ItemOp {
  item: string;
  text?: string | undefined;
  checked?: boolean | undefined;
  indent?: 'indent' | 'unindent' | undefined;
  move?: ItemPlacementInput | undefined;
  /** Move the item (with its nested items) to another checklist. `move` then places it there. */
  toList?: string | undefined;
}

interface Plan {
  summary: string;
  nodes: RawNode[];
  labels?: RawLabel[] | undefined;
  created: string[];
  notes: string[];
  verify?: (() => string[]) | undefined;
  details?: Record<string, unknown> | undefined;
  shared?: JournalEntry['shared'];
  /** An undo: the journal entry it reverts. */
  undoOf?: string | undefined;
}

const MAX_LABELS = 50;
/** Notes sent to the trash and items removed are counted over this window, not only per call. */
const RECENT_MS = 10 * 60_000;
const MAX_LABEL_LENGTH = 50;
const IDEMPOTENCY_TTL_MS = 3600_000;
const textHash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

export class KeepService {
  readonly email: string;
  readonly policy: Policy;
  readonly views: ViewCache;
  readonly engine: SyncEngine;
  readonly #media: MediaClient | undefined;
  readonly #snapshot: SnapshotStore | undefined;
  readonly #journal: Journal | undefined;
  readonly #now: () => number;
  readonly #createdByServer = new Set<string>();
  readonly #seen = new Map<string, string>();
  readonly #idempotency = new Map<string, { noteId: string; at: number }>();
  /** When each note was sent to the trash and each item removed, for the last RECENT_MS. */
  readonly #recent = new Map<'trash' | 'items', number[]>();
  #saveTimer: NodeJS.Timeout | undefined;
  #lastError: string | undefined;
  #needsSignIn = false;

  constructor(deps: KeepServiceDeps) {
    this.email = deps.email;
    this.engine = deps.engine;
    this.policy = deps.policy;
    this.#media = deps.media;
    this.#snapshot = deps.snapshot;
    this.#journal = deps.journal;
    this.#now = deps.now ?? Date.now;
    this.views = new ViewCache(deps.email);
  }

  /** Load the encrypted cache (if any) and the journal's created ids. No network. */
  async init(): Promise<void> {
    const cached = await this.#snapshot?.load();
    if (cached) this.engine.state = cached;
    this.views.rebuild(this.engine.state);
    // Entries past their days leave the file here, once per start.
    for (const e of (await this.#journal?.prune()) ?? []) for (const id of e.created) this.#createdByServer.add(id);
  }

  /**
   * With a scope label, notes SuperKeep created may be changed too. Another
   * SuperKeep process on the same data folder (another app, another session)
   * may have created some since this one started: its journal says which.
   */
  async #learnCreated(): Promise<void> {
    if (!this.policy.opts.scopeLabel || !this.#journal) return;
    for (const e of await this.#journal.entries()) for (const id of e.created) this.#createdByServer.add(id);
  }

  /** How many notes went to the trash, or items were removed, in the last RECENT_MS. */
  #recentCount(kind: 'trash' | 'items'): number {
    const now = this.#now();
    const kept = (this.#recent.get(kind) ?? []).filter((at) => now - at < RECENT_MS);
    this.#recent.set(kind, kept);
    return kept.length;
  }

  /** After a change: counted, or the count starts over when the user just said yes to it. */
  #count(kind: 'trash' | 'items', n: number, confirmed: boolean): void {
    if (confirmed) this.#recent.set(kind, []);
    else if (n > 0) this.#recent.set(kind, [...(this.#recent.get(kind) ?? []), ...Array<number>(n).fill(this.#now())]);
  }

  // ------------------------------------------------------------------ reads

  get lastSyncAt(): number | undefined {
    return this.engine.state.lastSyncAt;
  }

  get lastError(): string | undefined {
    return this.#lastError;
  }

  /** The last sync failed because Google no longer accepts the saved sign-in. */
  get needsSignIn(): boolean {
    return this.#needsSignIn;
  }

  /** Syncs now, to tell whether Google Keep answers and still accepts the saved sign-in. */
  async checkAccess(): Promise<{ ok: true } | { ok: false; needsSignIn: boolean; message: string }> {
    await this.refresh(true).catch(() => {}); // the failure is recorded below
    return this.#lastError === undefined ? { ok: true } : { ok: false, needsSignIn: this.#needsSignIn, message: this.#lastError };
  }

  /** Incremental sync when the cache is older than the freshness window (or when forced). */
  async refresh(force = false): Promise<void> {
    const last = this.engine.state.lastSyncAt;
    if (!force && last && this.#now() - last < this.policy.opts.freshSeconds * 1000) return;
    try {
      await this.engine.exclusive(async () => {
        const delta = await this.engine.syncUnlocked();
        this.views.update(this.engine.state, delta);
      });
      this.#lastError = undefined;
      this.#needsSignIn = false;
      this.#scheduleSave();
    } catch (err) {
      this.#lastError = why(err);
      this.#needsSignIn = needsSignIn(err);
      if (!this.engine.state.lastSyncAt) throw err; // nothing cached to fall back on
    }
  }

  /** Views the model may see. */
  visible(): NoteView[] {
    return [...this.views.views.values()].filter((v) => !this.policy.isHidden(v));
  }

  isUntrusted(v: NoteView): boolean {
    return this.policy.isUntrusted(v, this.email);
  }

  resolve(ref: string): NoteView {
    return resolveNote(ref, this.visible());
  }

  /** Remember what text the model has seen, to guard `replace`. */
  markSeen(views: NoteView[]): void {
    for (const v of views) this.#seen.set(v.id, textHash(v.kind === 'list' ? v.items.map((i) => `${i.checked}${i.text}`).join('\n') : v.text));
  }

  search(params: SearchParams): NoteView[] {
    return runSearch(this.visible(), this.views.index, params);
  }

  overview() {
    const all = this.visible();
    const active = all.filter((v) => !v.trashed);
    const labelCounts = new Map<string, number>();
    for (const v of active) for (const l of v.labels) labelCounts.set(l, (labelCounts.get(l) ?? 0) + 1);
    for (const l of this.engine.state.labels.values()) if (!labelCounts.has(l.name)) labelCounts.set(l.name, 0);
    const colors = new Map<string, number>();
    for (const v of active) if (v.color !== 'DEFAULT') colors.set(v.color, (colors.get(v.color) ?? 0) + 1);
    const byUpdated = [...active].sort((a, b) => Date.parse(b.updatedAt ?? '0') - Date.parse(a.updatedAt ?? '0'));
    return {
      account: this.email,
      lastSyncAt: this.engine.state.lastSyncAt ? new Date(this.engine.state.lastSyncAt).toISOString() : undefined,
      syncError: this.#lastError,
      totals: {
        notes: active.filter((v) => v.kind === 'note' && !v.archived).length,
        lists: active.filter((v) => v.kind === 'list' && !v.archived).length,
        archived: active.filter((v) => v.archived).length,
        trashed: all.filter((v) => v.trashed).length,
        pinned: active.filter((v) => v.pinned).length,
        withReminders: active.filter((v) => v.reminder).length,
        sharedWithMe: active.filter((v) => !v.ownedByMe).length,
        withAttachments: active.filter((v) => v.attachments.length).length,
      },
      labels: [...labelCounts].map(([name, notes]) => ({ name, notes })).sort((a, b) => b.notes - a.notes || a.name.localeCompare(b.name)),
      colors: [...colors].map(([color, notes]) => ({ color, notes })).sort((a, b) => b.notes - a.notes),
      pinned: byUpdated.filter((v) => v.pinned && !v.archived).slice(0, 10),
      recent: byUpdated.slice(0, 5),
    };
  }

  /** Download an attachment (image, drawing snapshot or audio). */
  /** An attachment's bytes. Images and drawings come resized by Google unless size is "original". */
  async attachment(ref: string, attachmentId: string | undefined, size: MediaSize = 'standard', maxBytes = 10 * 1024 * 1024) {
    return this.#download(this.resolve(ref), attachmentId, size, maxBytes);
  }

  async #download(view: NoteView, attachmentId: string | undefined, size: MediaSize, maxBytes: number) {
    if (!this.#media) throw new UserError('unsupported', 'Attachments are not available in this mode.');
    const att = attachmentId ? view.attachments.find((a) => a.id === attachmentId) : view.attachments[0];
    if (!att) throw new UserError('not_found', attachmentId ? `Attachment ${attachmentId} is not in this note.` : 'This note has no attachments.', { attachments: view.attachments });
    const note = this.engine.get(view.id);
    const blob = this.engine.get(att.id);
    if (!note?.serverId || !blob?.serverId) throw new UserError('not_found', 'The attachment is not uploaded yet.');
    const media = this.#media;
    const link = await media.mediaLink(note.serverId, blob.serverId, blob.blob?.drawingInfo?.drawingId);
    // Over the limit is an answer the model can act on, not an outage.
    const tooLarge = () =>
      new UserError('limit', `This attachment is larger than ${Math.round(maxBytes / 1048576)} MB, too large to hand over here.${att.type === 'audio' ? '' : ' Ask for size "standard" or "small".'} keep_export saves it as a file at its original size.`);
    const fetch = async (url: string) => {
      const got = await media.download(url, maxBytes).catch((err: unknown) => {
        throw err instanceof KeepHttpError && err.status === 413 ? tooLarge() : err;
      });
      if (got.bytes.length > maxBytes) throw tooLarge();
      return got;
    };
    const sized = sizedMediaLink(link, att.type, size);
    if (sized !== link) {
      try {
        return { view, attachment: att, ...(await fetch(sized)), resized: true };
      } catch {
        // Google would not resize this one: send the original.
      }
    }
    return { view, attachment: att, ...(await fetch(link)), resized: false };
  }

  /**
   * What an export reads. The model gets the notes it may see; `all` (the
   * user's own backup from the terminal) includes hidden ones too.
   */
  exportSource(opts: { all?: boolean } = {}): ExportSource {
    const notes = opts.all ? [...this.views.views.values()] : this.visible();
    return {
      account: this.email,
      notes,
      raw: (id) => ({ note: this.engine.get(id), children: this.engine.children(id) }),
      attachment: async (noteId, attachmentId) => {
        const view = this.views.get(noteId);
        if (!view) throw new UserError('not_found', `Note ${noteId} is no longer in Keep.`);
        const got = await this.#download(view, attachmentId, 'original', 50 * 1024 * 1024);
        return { bytes: got.bytes, contentType: got.contentType };
      },
    };
  }

  // ----------------------------------------------------------------- writes

  #writable(ref: string): NoteView {
    const view = this.resolve(ref);
    const block = this.policy.writeBlock(view, (id) => this.#createdByServer.has(id));
    if (block) throw new UserError(this.policy.opts.readOnly ? 'read_only' : 'protected', block);
    return view;
  }

  /**
   * One question per change. `reasons` are the sentences that say why it needs
   * the user's yes; with none it goes ahead. A yes given for a preview counts
   * only while the change still matches that preview.
   */
  #confirm(confirmed: Confirmed, reasons: (string | false | undefined)[], preview: Record<string, unknown>) {
    const why = reasons.filter((r): r is string => !!r);
    if (why.length) requireConfirm(confirmed, why.join(' '), preview);
  }

  /**
   * Writing into a note other people can read hands them that content, so it
   * is asked first, unless the user trusts every one of them. Returns the
   * sentence for the question and who to show; nothing when nobody else reads
   * the notes.
   */
  #seenByOthers(views: NoteView[], what: string): { reason?: string; sharedWith?: string[] } {
    const shared = views.map((v) => ({ v, people: this.policy.audience(v, this.email) })).filter((s) => s.people.length);
    if (!shared.length) return {};
    const people = [...new Set(shared.flatMap((s) => s.people))];
    const where =
      views.length === 1 ? `"${shared[0]!.v.title || '(untitled)'}" is shared with ${people.join(', ')}` : `${shared.length} of these notes are shared with other people (${people.join(', ')})`;
    return { reason: `${where}: they will see ${what}. People listed as trusted in SuperKeep's settings are not asked about.`, sharedWith: people };
  }

  /** The notes of a result. Never one the model may not see. */
  #shown(ids: string[]): NoteView[] {
    return ids.map((id) => this.views.get(id)).filter((v): v is NoteView => !!v && !this.policy.isHidden(v));
  }

  /**
   * A label reaches every note that carries it, so renaming, merging or
   * deleting one follows the rules of those notes: each must be a note the
   * model may change. Hidden notes are never named or counted.
   */
  #labelBlock(label: RawLabel, action: string): NoteView[] {
    const using = [...this.views.views.values()].filter((v) => v.labelIds.includes(label.mainId));
    const blocked = using.filter((v) => this.policy.writeBlock(v, (id) => this.#createdByServer.has(id)));
    if (!blocked.length) return using;
    const named = blocked.filter((v) => !this.policy.isHidden(v)).slice(0, 5).map(candidate);
    throw new UserError(
      'protected',
      `"${label.name}" cannot be ${action} here: it is on notes SuperKeep may not change (protected, hidden or outside the label it works in).`,
      named.length ? { notes: named } : undefined,
    );
  }

  #raw(id: string): RawNode {
    const node = this.engine.get(id);
    if (!node) throw new UserError('not_found', `Note ${id} is no longer in Keep.`);
    return node;
  }

  #items(noteId: string): RawNode[] {
    return orderItems(this.engine.children(noteId).filter((c) => c.type === 'LIST_ITEM'));
  }

  #labelIds(names: string[], createMissing: boolean | undefined, newLabels: RawLabel[]): string[] {
    const byName = new Map<string, RawLabel>();
    for (const l of [...this.engine.state.labels.values(), ...newLabels]) byName.set(fold(l.name), l);
    const missing: string[] = [];
    const ids: string[] = [];
    for (const name of names) {
      const label = byName.get(fold(name.trim()));
      if (label) ids.push(label.mainId);
      else missing.push(name.trim());
    }
    if (missing.length && !createMissing)
      throw new UserError('not_found', `Unknown label${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Set create_missing_labels: true to create them.`, {
        existingLabels: [...this.engine.state.labels.values()].map((l) => l.name),
      });
    for (const name of missing) {
      this.#validateLabelName(name, [...this.engine.state.labels.values(), ...newLabels]);
      const label = newLabel(name);
      newLabels.push(label);
      byName.set(fold(name), label);
      ids.push(label.mainId);
    }
    return [...new Set(ids)];
  }

  #validateLabelName(name: string, existing: RawLabel[]) {
    if (!name.trim()) throw new UserError('invalid', 'Label names cannot be empty.');
    if (name.length > MAX_LABEL_LENGTH) throw new UserError('invalid', `Label names are limited to ${MAX_LABEL_LENGTH} characters.`);
    if (existing.some((l) => fold(l.name) === fold(name))) throw new UserError('invalid', `A label named "${name}" already exists.`);
    if (existing.length + 1 > MAX_LABELS) throw new UserError('limit', `Keep allows at most ${MAX_LABELS} labels.`);
  }

  /** The write pipeline. See the comment at the top of this file. */
  async #mutate(tool: string, build: () => Plan): Promise<MutationResult> {
    if (this.policy.opts.readOnly) throw new UserError('read_only', 'SuperKeep is running in read-only mode.');
    await this.#learnCreated();
    return this.engine.exclusive(async () => {
      const fresh = await this.engine.syncUnlocked();
      this.views.update(this.engine.state, fresh);
      const plan = build();
      if (!plan.nodes.length && !plan.labels) {
        return { journalId: undefined, summary: `Nothing to change: ${plan.summary}`, notes: this.#shown(plan.notes), warnings: [], details: plan.details };
      }
      const before = plan.nodes.map((n) => this.engine.get(n.id)).filter((n): n is RawNode => !!n).map((n) => structuredClone(n));
      const labelsBefore = plan.labels ? [...this.engine.state.labels.values()].map((l) => structuredClone(l)) : undefined;
      const labelsAfter = plan.labels?.map((l) => structuredClone(l));

      let refused: WriteOutcome['failed'] = [];
      try {
        const outcome = await this.engine.writeUnlocked(plan.nodes, plan.labels);
        this.views.update(this.engine.state, outcome.delta);
        refused = outcome.failed;
        const reread = await this.engine.syncUnlocked();
        this.views.update(this.engine.state, reread);
      } catch (err) {
        if (err instanceof UserError) throw err;
        // The request may have reached Google even though the answer did not
        // come back. Look before answering, so a retry never duplicates.
        const reason = why(err);
        try {
          const delta = await this.engine.syncUnlocked();
          this.views.update(this.engine.state, delta);
        } catch {
          throw new UserError('not_saved', `Could not confirm whether Keep saved the change (${reason}). Check the note with keep_get before trying again.`);
        }
        if (!this.#landed(plan)) throw new UserError('not_saved', `Keep did not save the change (${reason}). Nothing changed; it is safe to try again.`);
      }
      const warnings = plan.verify?.() ?? [];

      const entry: JournalEntry = {
        id: newEntryId(),
        at: new Date(this.#now()).toISOString(),
        tool,
        summary: plan.summary,
        noteIds: plan.notes,
        before,
        created: plan.created,
        labelsBefore,
        ...(labelsAfter ? { labelsAfter } : {}),
        ...(plan.shared ? { shared: plan.shared } : {}),
        ...(plan.undoOf ? { undoOf: plan.undoOf } : {}),
      };
      for (const id of plan.created) this.#createdByServer.add(id);
      await this.#journal?.append(entry);
      this.#scheduleSave();
      const journalId = this.#journal ? entry.id : undefined;
      if (refused.length) {
        // Keep answered, and refused part of it. Whatever it did save is in the
        // journal already, so it can be reverted.
        throw new UserError(
          'not_saved',
          `Keep did not save all of the change (${[...new Set(refused.map((f) => f.status))].join(', ')}). Check the notes with keep_get before trying again.${journalId ? ` keep_undo with id ${journalId} reverts what was saved.` : ''}`,
          { results: refused, ...(journalId ? { journal_id: journalId } : {}) },
        );
      }
      const notes = this.#shown(plan.notes);
      this.markSeen(notes);
      return { journalId, summary: plan.summary, notes, warnings, details: plan.details };
    });
  }

  /** True when the server already holds every node and label of the plan as written. */
  #landed(plan: Plan): boolean {
    const FIELDS = ['title', 'text', 'checked', 'color', 'isPinned', 'isArchived', 'sortValue', 'superListItemId'] as const;
    for (const n of plan.nodes) {
      const s = this.engine.get(n.id);
      if (isSet(n.timestamps?.deleted)) {
        if (s && !isSet(s.timestamps?.deleted)) return false;
        continue;
      }
      if (!s) return false;
      for (const k of FIELDS) if (k in n && JSON.stringify(n[k] ?? null) !== JSON.stringify(s[k] ?? null)) return false;
      if (isSet(n.timestamps?.trashed) !== isSet(s.timestamps?.trashed)) return false;
      if (n.labelIds) {
        const active = (ids: RawNode['labelIds']) => (ids ?? []).filter((l) => !isSet(l.deleted)).map((l) => l.labelId).sort().join();
        if (active(n.labelIds) !== active(s.labelIds)) return false;
      }
    }
    if (plan.labels) {
      const names = (ls: Iterable<RawLabel>) => [...ls].filter((l) => !isSet(l.timestamps?.deleted)).map((l) => `${l.mainId}=${l.name}`).sort().join();
      if (names(plan.labels) !== names(this.engine.state.labels.values())) return false;
    }
    return true;
  }

  async create(input: CreateInput): Promise<MutationResult> {
    if (input.idempotencyKey) {
      const hit = this.#idempotency.get(input.idempotencyKey);
      if (hit && this.#now() - hit.at < IDEMPOTENCY_TTL_MS) {
        const v = this.views.get(hit.noteId);
        if (v) return { journalId: undefined, summary: 'Already created (same idempotency_key).', notes: [v], warnings: [] };
      }
    }
    if (input.color) checkColor(input.color);
    const key = input.idempotencyKey;
    const result = await this.#mutate('keep_create', () => {
      // After the fresh sync: a create whose answer was lost may be on the server already.
      const pending = key ? this.#idempotency.get(key) : undefined;
      if (pending && this.#now() - pending.at < IDEMPOTENCY_TTL_MS && this.views.get(pending.noteId))
        return { summary: 'already created (same idempotency_key)', nodes: [], created: [], notes: [pending.noteId] };
      const newLabels: RawLabel[] = [];
      const labelIds = input.labels?.length ? this.#labelIds(input.labels, input.createMissingLabels, newLabels) : [];
      const top = newTopLevel(input.kind === 'list' ? 'LIST' : 'NOTE', {
        title: input.title ?? '',
        sortValue: topNoteSortValue(this.engine.topLevel()),
        color: input.color?.toUpperCase(),
        labelIds,
        pinned: input.pinned,
        archived: input.archived,
      });
      const nodes: RawNode[] = [top];
      const warnings: string[] = [];
      if (input.kind === 'list') {
        const items = input.items ?? (input.text ? input.text.split('\n').filter((l) => l.trim()).map((text) => ({ text })) : []);
        nodes.push(...buildItems(top, items, planSortValues([], items.length, { at: 'bottom' }).values, undefined, warnings));
      } else {
        if (input.items?.length) throw new UserError('invalid', 'Text notes take `text`; use kind: "list" for items.');
        nodes.push(newItem(top, input.text ?? '', { sortValue: String(1n << 20n) }));
      }
      const wanted = { title: top.title ?? '', items: nodes.filter((n) => n.type === 'LIST_ITEM').map((n) => ({ text: n.text, checked: n.checked })) };
      if (key) this.#idempotency.set(key, { noteId: top.id, at: this.#now() });
      return {
        summary: `Created ${input.kind} "${top.title || '(untitled)'}"`,
        nodes,
        labels: newLabels.length ? [...this.engine.state.labels.values(), ...newLabels] : undefined,
        created: nodes.map((n) => n.id),
        notes: [top.id],
        verify: () => [...warnings, ...this.#verifyCreated(top.id, wanted)],
      };
    });
    return result;
  }

  #verifyCreated(id: string, wanted: { title: string; items: { text: string | undefined; checked: boolean | undefined }[] }): string[] {
    const v = this.views.get(id);
    if (!v) return ['Keep accepted the note but it does not appear after syncing again. Check keep_search in a moment.'];
    const out: string[] = [];
    if (v.title !== wanted.title) out.push(`Keep stored the title as "${v.title}".`);
    if (v.kind === 'list') {
      for (const w of wanted.items) {
        const got = v.items.find((i) => i.text === w.text);
        if (got && !!w.checked !== got.checked) out.push(`Keep stored "${w.text}" as ${got.checked ? 'checked' : 'unchecked'}.`);
      }
    }
    return out;
  }

  async update(refs: string[], input: UpdateInput, opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    if (!refs.length) throw new UserError('invalid', 'Give at least one note.');
    if (refs.length > this.policy.opts.maxBatch) throw new UserError('limit', `At most ${this.policy.opts.maxBatch} notes per call.`);
    if (input.color) checkColor(input.color);
    if (input.text && refs.length > 1 && input.text.mode !== 'append' && input.text.mode !== 'prepend')
      throw new UserError('invalid', 'Text replace and edit work on one note at a time.');
    return this.#mutate('keep_update', () => {
      const views = refs.map((r) => this.#writable(r));
      const others = input.title !== undefined || input.text !== undefined ? this.#seenByOthers(views, 'what is written') : {};
      const limit = this.policy.opts.confirm.notes;
      const many = views.length > limit && `This changes ${views.length} notes.`;
      // Notes sent to the trash a few at a time add up: past the limit within
      // a few minutes, the next ones ask too.
      const trashing = input.trashed === true ? views.filter((v) => !v.trashed).length : 0;
      const recent = trashing && !many ? this.#recentCount('trash') : 0;
      const manyTrashed = !many && trashing > 0 && recent + trashing > limit && `This moves ${trashing} more note${trashing === 1 ? '' : 's'} to the trash, after ${recent} in the last 10 minutes.`;
      this.#confirm(opts.confirmed, [many, manyTrashed, others.reason], {
        notes: views.map(candidate),
        changes: describeUpdate(input),
        ...(others.sharedWith ? { sharedWith: others.sharedWith } : {}),
      });
      if (trashing) this.#count('trash', trashing, !!(many || manyTrashed));
      const nodes: RawNode[] = [];
      const created: string[] = [];
      const newLabels: RawLabel[] = [];
      const expected = new Map<string, Partial<NoteView>>();
      for (const view of views) {
        const raw = this.#raw(view.id);
        const changes: Partial<RawNode> = {};
        const want: Partial<NoteView> = {};
        if (input.title !== undefined) (changes.title = input.title), (want.title = input.title);
        if (input.color) (changes.color = input.color.toUpperCase()), (want.color = input.color.toUpperCase());
        if (input.pinned !== undefined) (changes.isPinned = input.pinned), (want.pinned = input.pinned);
        if (input.archived !== undefined) (changes.isArchived = input.archived), (want.archived = input.archived);
        if (input.trashed !== undefined) {
          changes.timestamps = { ...raw.timestamps, trashed: input.trashed ? keepTime() : EPOCH };
          want.trashed = input.trashed;
        }
        if (input.labels) {
          const current = (raw.labelIds ?? []).filter((l) => !isSet(l.deleted)).map((l) => l.labelId);
          let next = input.labels.set ? this.#labelIds(input.labels.set, input.createMissingLabels, newLabels) : current;
          if (input.labels.add?.length) next = [...new Set([...next, ...this.#labelIds(input.labels.add, input.createMissingLabels, newLabels)])];
          if (input.labels.remove?.length) {
            const names = new Set(input.labels.remove.map((n) => fold(n.trim())));
            const drop = new Set([...this.engine.state.labels.values()].filter((l) => names.has(fold(l.name))).map((l) => l.mainId));
            next = next.filter((id) => !drop.has(id));
          }
          changes.labelIds = next.map((labelId) => ({ labelId, deleted: EPOCH }));
          want.labelIds = next;
        }
        const children: RawNode[] = [];
        if (input.kind && input.kind !== view.kind) {
          if (input.text) throw new UserError('invalid', 'Convert and edit the text in two separate calls.');
          if (view.attachments.length)
            throw new UserError('unsupported', `"${view.title || 'This note'}" has attachments, which Keep may drop when converting. Convert it in the Keep app instead.`);
          const converted = this.#convert(raw, input.kind);
          changes.type = input.kind === 'list' ? 'LIST' : 'NOTE';
          children.push(...converted.nodes);
          created.push(...converted.created);
          want.kind = input.kind;
          if (converted.text !== undefined) want.text = converted.text;
        }
        const userEdited = input.title !== undefined || input.text !== undefined || changes.type !== undefined;
        if (Object.keys(changes).length) nodes.push(patch(raw, changes, { userEdited }));
        nodes.push(...children);
        if (input.text) {
          if (view.kind === 'list') throw new UserError('invalid', `"${view.title || 'This note'}" is a list: use keep_add_items or keep_update_items.`);
          if (input.text.mode === 'replace' && view.text) {
            const seen = this.#seen.get(view.id);
            if (seen !== textHash(view.text))
              throw new UserError('conflict', seen ? 'The note changed since you last read it. Here is the current text; decide again.' : 'Read the note with keep_get before replacing all of its text.', {
                currentText: view.text,
                id: view.id,
              });
          }
          const next = applyTextChange(view.text, input.text);
          want.text = next;
          const body = this.#items(view.id)[0];
          if (body) nodes.push(patch(body, { text: next }));
          else {
            const item = newItem(raw, next, { sortValue: String(1n << 20n) });
            nodes.push(item);
            created.push(item.id);
          }
          if (!Object.keys(changes).length) nodes.push(patch(raw, {}, { userEdited: true }));
        }
        expected.set(view.id, want);
      }
      return {
        summary: `Updated ${views.length === 1 ? `"${views[0]!.title || '(untitled)'}"` : `${views.length} notes`}: ${describeUpdate(input)}`,
        nodes,
        labels: newLabels.length ? [...this.engine.state.labels.values(), ...newLabels] : undefined,
        created,
        notes: views.map((v) => v.id),
        verify: () => this.#verifyFields(expected),
      };
    });
  }

  /**
   * Children for a text ↔ checklist conversion (checked against the real Keep):
   * when the type changes Keep drops the old children, so every old item is
   * deleted and the new ones are created; reusing an old node makes Keep
   * answer SUCCESS and keep nothing.
   */
  #convert(top: RawNode, target: 'note' | 'list'): { nodes: RawNode[]; created: string[]; text?: string } {
    const items = this.#items(top.id);
    const deleted = items.map((i) => patch(i, { timestamps: { ...i.timestamps, deleted: keepTime() } }));
    if (target === 'list') {
      const lines = items
        .map((i) => i.text ?? '')
        .join('\n')
        .split('\n')
        .map(parseChecklistLine)
        .filter((l) => l.text);
      const values = planSortValues([], lines.length, { at: 'bottom' }).values;
      const fresh = lines.map((l, k) => newItem(top, l.text, { sortValue: values[k]!, checked: l.checked }));
      return { nodes: [...deleted, ...fresh], created: fresh.map((n) => n.id) };
    }
    const text = items.map((i) => i.text ?? '').join('\n');
    const body = newItem(top, text, { sortValue: String(1n << 20n) });
    return { nodes: [...deleted, body], created: [body.id], text };
  }

  #verifyFields(expected: Map<string, Partial<NoteView>>): string[] {
    const out: string[] = [];
    for (const [id, want] of expected) {
      const v = this.views.get(id);
      if (!v) {
        out.push(`Note ${id} is no longer visible after the change.`);
        continue;
      }
      for (const [k, value] of Object.entries(want)) {
        const got = (v as unknown as Record<string, unknown>)[k];
        if (JSON.stringify(got) !== JSON.stringify(value)) out.push(`"${v.title || id}": Keep kept ${k} = ${JSON.stringify(got)} instead of ${JSON.stringify(value)}.`);
      }
    }
    return out;
  }

  async addItems(ref: string, items: NewItemInput[], opts: { placement?: ItemPlacementInput; dedupe?: boolean; confirmed?: Confirmed } = {}): Promise<MutationResult> {
    if (!items.length) throw new UserError('invalid', 'Give at least one item.');
    return this.#mutate('keep_add_items', () => {
      const view = this.#writable(ref);
      if (view.kind !== 'list') throw new UserError('invalid', `"${view.title || 'This note'}" is a text note: use keep_update with text.mode "append".`);
      const raw = this.#raw(view.id);
      const existing = this.#items(view.id);
      const nodes: RawNode[] = [];
      const skipped: string[] = [];
      const reopened: string[] = [];
      let toAdd = items;
      if (opts.dedupe ?? true) {
        const byText = new Map(existing.map((i) => [fold(i.text ?? '').trim(), i]));
        toAdd = [];
        for (const item of items) {
          const match = byText.get(fold(item.text).trim());
          if (!match) toAdd.push(item);
          else if (match.checked && !item.checked) {
            nodes.push(patch(match, { checked: false }));
            reopened.push(item.text);
          } else skipped.push(item.text);
        }
      }
      const others = toAdd.length ? this.#seenByOthers([view], 'the new items') : {};
      this.#confirm(opts.confirmed, [others.reason], { note: candidate(view), add: toAdd.map((i) => i.text), ...(others.sharedWith ? { sharedWith: others.sharedWith } : {}) });
      const warnings: string[] = [];
      if (toAdd.length) {
        const placement = this.#placement(opts.placement ?? 'bottom', view, existing);
        const plan = planSortValues(existing, toAdd.length, placement.sort);
        for (const [id, sortValue] of plan.renumbered) nodes.push(patch(existing.find((e) => e.id === id)!, { sortValue }));
        nodes.push(...buildItems(raw, toAdd, plan.values, placement.parentForIndent, warnings));
      }
      const added = toAdd.map((i) => i.text);
      return {
        summary: `Added ${added.length} item${added.length === 1 ? '' : 's'} to "${view.title || '(untitled)'}"${reopened.length ? `, unchecked ${reopened.length} already there` : ''}${skipped.length ? `, skipped ${skipped.length} duplicate${skipped.length === 1 ? '' : 's'}` : ''}`,
        nodes,
        created: nodes.filter((n) => !this.engine.get(n.id)).map((n) => n.id),
        notes: [view.id],
        details: { added, reopened, skipped },
        verify: () => warnings,
      };
    });
  }

  /** Placement for new or moved items. Items placed "after X" go after X's children. */
  #placement(input: ItemPlacementInput, view: NoteView, displayed: RawNode[]): { sort: Placement; parentForIndent: string | undefined } {
    if (input === 'top') return { sort: { at: 'top' }, parentForIndent: undefined };
    if (input === 'bottom') {
      const lastTop = [...displayed].reverse().find((i) => !i.superListItemId);
      return { sort: { at: 'bottom' }, parentForIndent: lastTop?.id };
    }
    const anchorRef = 'after' in input ? input.after : input.before;
    const anchor = resolveItem(anchorRef, view);
    const anchorRaw = displayed.find((i) => i.id === anchor.id)!;
    if ('before' in input) return { sort: { at: 'before', itemId: anchor.id }, parentForIndent: undefined };
    const familyRoot = anchorRaw.superListItemId ?? anchor.id;
    const family = displayed.filter((i) => i.id === familyRoot || i.superListItemId === familyRoot);
    const last = anchorRaw.superListItemId ? anchor.id : family[family.length - 1]!.id;
    return { sort: { at: 'after', itemId: last }, parentForIndent: familyRoot };
  }

  async updateItems(ref: string, ops: ItemOp[], bulk: { checkAll?: boolean; uncheckAll?: boolean } = {}, opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    if (!ops.length && !bulk.checkAll && !bulk.uncheckAll) throw new UserError('invalid', 'Nothing to change.');
    return this.#mutate('keep_update_items', () => {
      const view = this.#writable(ref);
      if (view.kind !== 'list') throw new UserError('invalid', `"${view.title || 'This note'}" is a text note, not a list.`);
      const displayed = this.#items(view.id);
      const byId = new Map(displayed.map((i) => [i.id, i]));
      const childrenOf = (id: string) => displayed.filter((i) => i.superListItemId === id);
      const changes = new Map<string, Partial<RawNode>>();
      const set = (id: string, c: Partial<RawNode>) => changes.set(id, { ...changes.get(id), ...c });
      let checkedCount = 0;
      const outgoing: { op: ItemOp; raw: RawNode }[] = [];

      if (bulk.checkAll || bulk.uncheckAll) for (const i of displayed) set(i.id, { checked: !!bulk.checkAll });
      for (const op of ops) {
        const item = resolveItem(op.item, view);
        const raw = byId.get(item.id)!;
        if (op.toList) {
          outgoing.push({ op, raw });
          continue;
        }
        if (op.text !== undefined) set(item.id, { text: op.text });
        if (op.checked !== undefined) {
          checkedCount++;
          set(item.id, { checked: op.checked });
          // Keep's rule: a parent stays checked only with all children checked in the same write.
          if (op.checked) for (const c of childrenOf(item.id)) set(c.id, { checked: true });
          else if (raw.superListItemId) set(raw.superListItemId, { checked: false });
        }
        if (op.indent === 'indent') {
          if (childrenOf(item.id).length) throw new UserError('invalid', `"${item.text}" has indented items under it; Keep allows one level only.`);
          const index = displayed.findIndex((i) => i.id === item.id);
          const above = displayed.slice(0, index).reverse().find((i) => !i.superListItemId && i.id !== item.id);
          if (!above) throw new UserError('invalid', 'The first item of a list cannot be indented.');
          set(item.id, { superListItemId: above.id });
        } else if (op.indent === 'unindent') set(item.id, { superListItemId: null });
        if (op.move) {
          const block = [raw, ...childrenOf(item.id)];
          const rest = displayed.filter((i) => !block.includes(i));
          const placement = this.#placement(op.move, { ...view, items: view.items.filter((i) => !block.some((b) => b.id === i.id)) }, rest);
          const plan = planSortValues(rest, block.length, placement.sort);
          plan.values.forEach((sortValue, k) => set(block[k]!.id, { sortValue }));
          for (const [id, sortValue] of plan.renumbered) set(id, { sortValue });
        }
      }
      if (bulk.checkAll || bulk.uncheckAll) checkedCount = displayed.length;

      // Moving to another checklist: the items (with their nested items) are
      // deleted here and created there, keeping text, checked state and nesting.
      const extra: RawNode[] = [];
      const created: string[] = [];
      const moved: string[] = [];
      let target: NoteView | undefined;
      if (outgoing.length) {
        target = this.#writable(outgoing[0]!.op.toList!);
        for (const o of outgoing) if (this.resolve(o.op.toList!).id !== target.id) throw new UserError('invalid', 'Move items to one list per call.');
        if (target.id === view.id) throw new UserError('invalid', 'That is the same list: use move to reorder items.');
        if (target.kind !== 'list') throw new UserError('invalid', `"${target.title || 'The target'}" is a text note, not a list.`);
        const targetRaw = this.#raw(target.id);
        let targetItems = this.#items(target.id);
        const targetPatches = new Map<string, string>();
        const done = new Set<string>();
        for (const { op, raw } of outgoing) {
          const block = [raw, ...(raw.superListItemId ? [] : childrenOf(raw.id))].filter((b) => !done.has(b.id));
          if (!block.length) continue;
          const placement = this.#placement(op.move ?? 'bottom', target, targetItems);
          const plan = planSortValues(targetItems, block.length, placement.sort);
          for (const [id, sortValue] of plan.renumbered) targetPatches.set(id, sortValue);
          targetItems = targetItems.map((t) => (plan.renumbered.has(t.id) ? { ...t, sortValue: plan.renumbered.get(t.id)! } : t));
          let parentId: string | null = null;
          block.forEach((b, k) => {
            const first = k === 0;
            const node = newItem(targetRaw, first && op.text !== undefined ? op.text : (b.text ?? ''), {
              sortValue: plan.values[k]!,
              checked: first && op.checked !== undefined ? op.checked : b.checked,
              superListItemId: first ? null : parentId,
            });
            if (first) parentId = node.id;
            extra.push(node);
            created.push(node.id);
            moved.push(node.text ?? '');
            targetItems = orderItems([...targetItems, node]);
            set(b.id, { timestamps: { ...b.timestamps, deleted: keepTime() } });
            done.add(b.id);
          });
        }
        for (const [id, sortValue] of targetPatches) extra.push(patch(this.#raw(id), { sortValue }));
      }
      // New text in a shared list, or items arriving in one, reach the people on it.
      const renamed = ops.some((op) => !op.toList && op.text !== undefined) ? this.#seenByOthers([view], 'the new text') : {};
      const arriving = target ? this.#seenByOthers([target], 'the items moved there') : {};
      const sharedWith = [...new Set([...(renamed.sharedWith ?? []), ...(arriving.sharedWith ?? [])])];
      this.#confirm(opts.confirmed, [checkedCount > this.policy.opts.confirm.itemsChecked && `This checks or unchecks ${checkedCount} items.`, renamed.reason, arriving.reason], {
        note: candidate(view),
        items: checkedCount,
        ...(target ? { toList: candidate(target), moved } : {}),
        ...(sharedWith.length ? { sharedWith } : {}),
      });

      const nodes: RawNode[] = [];
      for (const [id, c] of changes) {
        const raw = byId.get(id)!;
        const effective = Object.entries(c).some(([k, v]) => JSON.stringify(raw[k]) !== JSON.stringify(v));
        if (effective) nodes.push(patch(raw, c));
      }
      nodes.push(...extra);
      const wanted = new Map([...changes].filter(([, c]) => !c.timestamps).map(([id, c]) => [id, c]));
      const changedHere = nodes.length - extra.length - moved.length;
      return {
        summary: [
          changedHere > 0 || !moved.length ? `Updated ${changedHere} item${changedHere === 1 ? '' : 's'} in "${view.title || '(untitled)'}"` : '',
          moved.length ? `moved ${moved.length} item${moved.length === 1 ? '' : 's'} to "${target!.title || '(untitled)'}"` : '',
        ]
          .filter(Boolean)
          .join('; '),
        nodes,
        created,
        notes: target ? [view.id, target.id] : [view.id],
        verify: () => {
          const now = this.views.get(view.id);
          const out: string[] = [];
          if (target) {
            const there = this.views.get(target.id)?.items.map((i) => i.text) ?? [];
            for (const t of moved) if (!there.includes(t)) out.push(`"${t}" did not arrive in "${target.title || '(untitled)'}".`);
          }
          for (const [id, c] of wanted) {
            const got = now?.items.find((i) => i.id === id);
            if (!got) continue;
            if (c.checked !== undefined && got.checked !== c.checked) out.push(`Keep kept "${got.text}" ${got.checked ? 'checked' : 'unchecked'}.`);
            if (c.text !== undefined && got.text !== c.text) out.push(`Keep kept the text "${got.text}".`);
          }
          return out;
        },
      };
    });
  }

  async removeItems(ref: string, which: { items?: string[]; checked?: boolean }, opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    return this.#mutate('keep_remove_items', () => {
      const view = this.#writable(ref);
      if (view.kind !== 'list') throw new UserError('invalid', `"${view.title || 'This note'}" is a text note, not a list.`);
      const displayed = this.#items(view.id);
      const ids = new Set<string>();
      for (const r of which.items ?? []) ids.add(resolveItem(r, view).id);
      if (which.checked) for (const i of view.items) if (i.checked) ids.add(i.id);
      if (!ids.size) throw new UserError('not_found', 'No items to remove.');
      const removed = view.items.filter((i) => ids.has(i.id)).map((i) => i.text);
      const limit = this.policy.opts.confirm.itemsRemoved;
      const many = ids.size > limit && `This removes ${ids.size} items.`;
      // Items removed a few at a time add up, like notes sent to the trash.
      const recent = many ? 0 : this.#recentCount('items');
      const manyRemoved = !many && recent + ids.size > limit && `This removes ${ids.size} more item${ids.size === 1 ? '' : 's'}, after ${recent} in the last 10 minutes.`;
      this.#confirm(opts.confirmed, [many, manyRemoved], { note: candidate(view), items: removed });
      this.#count('items', ids.size, !!(many || manyRemoved));
      const nodes: RawNode[] = [];
      for (const item of displayed) {
        if (ids.has(item.id)) nodes.push(patch(item, { timestamps: { ...item.timestamps, deleted: keepTime() } }));
        else if (item.superListItemId && ids.has(item.superListItemId)) nodes.push(patch(item, { superListItemId: null }));
      }
      return {
        summary: `Removed ${ids.size} item${ids.size === 1 ? '' : 's'} from "${view.title || '(untitled)'}"`,
        nodes,
        created: [],
        notes: [view.id],
        details: { removed },
      };
    });
  }

  labels(): { id: string; name: string; notes: number }[] {
    const counts = new Map<string, number>();
    for (const v of this.visible()) if (!v.trashed) for (const id of v.labelIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    return [...this.engine.state.labels.values()].map((l) => ({ id: l.mainId, name: l.name, notes: counts.get(l.mainId) ?? 0 })).sort((a, b) => a.name.localeCompare(b.name));
  }

  async manageLabels(input: { create?: string[]; rename?: { from: string; to: string }[] }): Promise<MutationResult> {
    return this.#mutate('keep_manage_labels', () => {
      const current = [...this.engine.state.labels.values()].map((l) => structuredClone(l));
      const created: string[] = [];
      const renamed: string[] = [];
      for (const r of input.rename ?? []) {
        const label = current.find((l) => fold(l.name) === fold(r.from));
        if (!label) throw new UserError('not_found', `No label named "${r.from}".`, { existingLabels: current.map((l) => l.name) });
        if (this.policy.isPolicyLabel(label.name)) throw new UserError('protected', `"${label.name}" is used by SuperKeep's privacy settings and cannot be renamed here.`);
        // Taking the name of a privacy label would put every note of this one under that setting.
        if (this.policy.isPolicyLabel(r.to)) throw new UserError('protected', `"${r.to.trim()}" is used by SuperKeep's privacy settings: no other label can take that name here.`);
        this.#labelBlock(label, 'renamed');
        if (fold(r.to) !== fold(r.from) && current.some((l) => fold(l.name) === fold(r.to))) throw new UserError('invalid', `A label named "${r.to}" already exists. Use keep_delete_label with merge_into to merge.`);
        if (!r.to.trim() || r.to.length > MAX_LABEL_LENGTH) throw new UserError('invalid', `Label names must be 1–${MAX_LABEL_LENGTH} characters.`);
        label.name = r.to.trim();
        label.timestamps = { ...label.timestamps, updated: keepTime() };
        renamed.push(`${r.from} → ${label.name}`);
      }
      for (const name of input.create ?? []) {
        if (current.some((l) => fold(l.name) === fold(name))) continue;
        this.#validateLabelName(name, current);
        const label = newLabel(name.trim());
        current.push(label);
        created.push(label.name);
      }
      const changed = created.length + renamed.length;
      return {
        summary: changed ? [created.length ? `created ${created.join(', ')}` : '', renamed.length ? `renamed ${renamed.join(', ')}` : ''].filter(Boolean).join('; ') : 'labels already as requested',
        nodes: [],
        labels: changed ? current : undefined,
        created: [],
        notes: [],
        details: { created, renamed },
      };
    });
  }

  async deleteLabel(name: string, opts: { mergeInto?: string; confirmed?: Confirmed } = {}): Promise<MutationResult> {
    return this.#mutate('keep_delete_label', () => {
      const label = [...this.engine.state.labels.values()].find((l) => fold(l.name) === fold(name));
      if (!label) throw new UserError('not_found', `No label named "${name}".`, { existingLabels: [...this.engine.state.labels.values()].map((l) => l.name) });
      if (this.policy.isPolicyLabel(label.name)) throw new UserError('protected', `"${label.name}" is used by SuperKeep's privacy settings and cannot be deleted here.`);
      const using = this.#labelBlock(label, opts.mergeInto ? 'merged' : 'deleted');
      const target = opts.mergeInto ? [...this.engine.state.labels.values()].find((l) => fold(l.name) === fold(opts.mergeInto!)) : undefined;
      if (opts.mergeInto && !target) throw new UserError('not_found', `No label named "${opts.mergeInto}" to merge into.`);
      if (target?.mainId === label.mainId) throw new UserError('invalid', 'Cannot merge a label into itself.');
      this.#confirm(opts.confirmed, [using.length > 0 && `"${label.name}" is on ${using.length} note${using.length === 1 ? '' : 's'}: ${target ? `they move to "${target.name}" and the label is deleted` : 'they lose the label'}.`], {
        label: label.name,
        notes: using.length,
        ...(target ? { mergeInto: target.name } : {}),
      });
      const nodes: RawNode[] = [];
      if (target) {
        for (const v of using) {
          const raw = this.#raw(v.id);
          const ids = [...new Set([...v.labelIds.filter((id) => id !== label.mainId), target.mainId])];
          nodes.push(patch(raw, { labelIds: ids.map((labelId) => ({ labelId, deleted: EPOCH })) }));
        }
      }
      const labels = [...this.engine.state.labels.values()].map((l) => (l.mainId === label.mainId ? { ...l, timestamps: { ...l.timestamps, deleted: keepTime(), updated: keepTime() } } : l));
      return {
        summary: `Deleted label "${label.name}"${target ? ` after moving ${using.length} notes to "${target.name}"` : ''}`,
        nodes,
        labels,
        created: [],
        notes: using.map((v) => v.id),
      };
    });
  }

  async deleteForever(refs: string[], opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    return this.#mutate('keep_delete_permanently', () => {
      const views = refs.map((r) => this.#writable(r));
      this.#confirm(opts.confirmed, [`This deletes ${views.length} note${views.length === 1 ? '' : 's'} forever. It cannot be undone, not even with keep_undo.`], { notes: views.map(candidate) });
      return {
        summary: `Deleted forever ${views.map((v) => `"${v.title || '(untitled)'}"`).join(', ')}`,
        nodes: views.map((v) => deleteForeverPatch(this.#raw(v.id))),
        created: [],
        notes: [],
      };
    });
  }

  async emptyTrash(opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    return this.#mutate('keep_empty_trash', () => {
      const trashed = this.visible().filter((v) => v.trashed);
      if (!trashed.length) return { summary: 'the trash is already empty', nodes: [], created: [], notes: [] };
      const blocked = trashed.filter((v) => this.policy.writeBlock(v, (id) => this.#createdByServer.has(id)));
      const target = trashed.filter((v) => !blocked.includes(v));
      this.#confirm(opts.confirmed, [`This deletes ${target.length} note${target.length === 1 ? '' : 's'} in the trash forever.`], { notes: target.map(candidate), skippedProtected: blocked.length });
      return {
        summary: `Emptied the trash (${target.length} notes)${blocked.length ? `; kept ${blocked.length} protected` : ''}`,
        nodes: target.map((v) => deleteForeverPatch(this.#raw(v.id))),
        created: [],
        notes: [],
      };
    });
  }

  // ------------------------------------------- images, versions and sharing

  /**
   * Attach an image. The attachment is created first, so Keep gives it a
   * serverId; then the bytes go up. When the upload fails, the empty
   * attachment is removed again, so the note never shows a broken image.
   */
  async attachImage(ref: string, image: ImageFile, opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    const media = this.#media;
    if (!media?.uploadMedia) throw new UserError('unsupported', 'Attaching images is not available in this mode.');
    if (this.policy.opts.readOnly) throw new UserError('read_only', 'SuperKeep is running in read-only mode.');
    await this.#learnCreated();
    return this.engine.exclusive(async () => {
      this.views.update(this.engine.state, await this.engine.syncUnlocked());
      const view = this.#writable(ref);
      const title = view.title || '(untitled)';
      if (view.trashed) throw new UserError('invalid', `"${title}" is in the trash. Restore it first (keep_update with trashed: false).`);
      const others = this.#seenByOthers([view], 'the image');
      this.#confirm(opts.confirmed, [others.reason], { note: candidate(view), ...(others.sharedWith ? { sharedWith: others.sharedWith } : {}) });
      const note = this.#raw(view.id);
      if (!note.serverId) throw new UserError('not_saved', 'Keep has not finished saving this note yet. Try again in a moment.');
      const blob = newImageBlob(note, { mimetype: image.mimetype, width: image.width, height: image.height, byteSize: image.bytes.length });

      // Removes the attachment when the image did not make it, so no broken image stays behind.
      const removeEmpty = async () => {
        try {
          const delta = await this.engine.syncUnlocked();
          this.views.update(this.engine.state, delta);
          const left = this.engine.get(blob.id);
          if (left) this.views.update(this.engine.state, (await this.engine.writeUnlocked([deleteForeverPatch(left)])).delta);
        } catch {
          // The next sync shows it; keep_undo of nothing is needed: the journal has no entry.
        }
      };
      try {
        const created = await this.engine.writeUnlocked([blob]);
        this.views.update(this.engine.state, created.delta);
        if (created.failed.length) throw new UserError('not_saved', `Keep did not create the attachment (${created.failed.map((f) => f.status).join(', ')}). Nothing changed.`);
      } catch (err) {
        await removeEmpty();
        if (err instanceof UserError) throw err;
        throw new UserError('not_saved', `Could not reach Keep to add the image (${why(err)}). Nothing was added.`);
      }
      const stored = this.engine.get(blob.id);
      try {
        if (!stored?.serverId) throw new Error('Keep gave the attachment no id');
        await media.uploadMedia!(note.serverId, stored.serverId, image.bytes, image.mimetype);
      } catch (err) {
        await removeEmpty();
        throw new UserError('not_saved', `Keep did not accept the image (${why(err)}). Nothing was added.`);
      }
      this.views.update(this.engine.state, await this.engine.syncUnlocked());
      const after = this.engine.get(blob.id);
      const warnings = after?.blob?.is_uploaded === false ? ['Keep has the image but has not finished processing it; it shows up in the note in a moment.'] : [];
      const entry: JournalEntry = {
        id: newEntryId(),
        at: new Date(this.#now()).toISOString(),
        tool: 'keep_attach_image',
        summary: `Attached an image to "${title}"`,
        noteIds: [view.id],
        before: [],
        created: [blob.id],
      };
      this.#createdByServer.add(blob.id);
      await this.#journal?.append(entry);
      this.#scheduleSave();
      const notes = [this.views.get(view.id)].filter((v): v is NoteView => !!v);
      this.markSeen(notes);
      return {
        journalId: this.#journal ? entry.id : undefined,
        summary: entry.summary,
        notes,
        warnings,
        details: { attachment: blob.id, type: image.mimetype, width: image.width, height: image.height, bytes: image.bytes.length },
      };
    });
  }

  #historyNote(ref: string): { view: NoteView; serverId: string } {
    const view = this.resolve(ref);
    const serverId = this.engine.get(view.id)?.serverId;
    if (!serverId) throw new UserError('not_found', 'Keep has not saved this note yet, so it has no versions.');
    return { view, serverId };
  }

  /**
   * Keep's own version history of a note (edits from every app and device),
   * newest first. `before` is the `next` of the page before: Keep pages by
   * revision number, and the versions that follow are older than that one.
   */
  async versions(ref: string, limit = 20, before?: string): Promise<{ view: NoteView; versions: VersionInfo[]; next: string | undefined }> {
    if (!this.#media?.revisions) throw new UserError('unsupported', 'Version history is not available in this mode.');
    if (before !== undefined && !/^\d{1,15}$/.test(before)) throw new UserError('invalid', 'Use the next_cursor of the previous keep_versions call.');
    await this.refresh();
    const { view, serverId } = this.#historyNote(ref);
    const page = await this.#media.revisions(serverId, { pageSize: Math.min(Math.max(limit, 1), 50), ...(before ? { fromRevision: before } : {}) });
    const names = new Map((page.contributors ?? []).map((c) => [String(c.id), c.name ?? 'unknown']));
    const versions = (page.revisionTiles ?? [])
      .filter((t) => t.revision !== undefined && t.revision !== null)
      .map((t) => ({ revision: String(t.revision), at: typeof t.timestamp === 'string' ? t.timestamp : undefined, by: (t.contributorIds ?? []).map((id) => names.get(String(id)) ?? 'unknown') }));
    // Keep names the revision to go on from only while older versions remain.
    const next = page.nextRevision === undefined || page.nextRevision === null || !versions.length ? undefined : String(page.nextRevision);
    return { view, versions, next };
  }

  /** The content of one past version. Keep's export has no title and no checked state for list items. */
  async version(ref: string, revision: string): Promise<{ view: NoteView; revision: string; content: VersionContent }> {
    if (!this.#media?.revisionHtml) throw new UserError('unsupported', 'Version history is not available in this mode.');
    if (!/^\d+$/.test(revision)) throw new UserError('invalid', `"${revision}" is not a version number. keep_versions lists them.`);
    await this.refresh();
    const { view, serverId } = this.#historyNote(ref);
    const html = await this.#media.revisionHtml(serverId, revision);
    return { view, revision, content: versionFromHtml(html) };
  }

  /**
   * Add or remove people on a note. Always asks first: sharing sends the note
   * to someone else's Keep, and Google emails them about it.
   */
  async share(ref: string, change: { add?: string[] | undefined; remove?: string[] | undefined }, opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    const norm = (list: string[] | undefined) => [...new Set((list ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean))];
    const add = norm(change.add);
    const remove = norm(change.remove);
    if (!add.length && !remove.length) throw new UserError('invalid', 'Give the emails to add or to remove.');
    const bad = [...add, ...remove].filter((e) => !SHARE_EMAIL.test(e));
    if (bad.length) throw new UserError('invalid', `Not an email address: ${bad.join(', ')}.`);
    const both = add.filter((e) => remove.includes(e));
    if (both.length) throw new UserError('invalid', `${both.join(', ')} is both added and removed.`);
    if (add.includes(this.email.toLowerCase()) || remove.includes(this.email.toLowerCase())) throw new UserError('invalid', 'That is this account itself.');
    return this.#mutate('keep_share', () => {
      const view = this.#writable(ref);
      const title = view.title || '(untitled)';
      if (view.trashed) throw new UserError('invalid', `"${title}" is in the trash. Restore it first (keep_update with trashed: false).`);
      const current = new Map(view.collaborators.map((c) => [c.email.toLowerCase(), c.role]));
      const toAdd = add.filter((e) => !current.has(e));
      const toRemove = remove.filter((e) => current.has(e));
      const owner = toRemove.find((e) => current.get(e) === 'owner');
      if (owner) throw new UserError('invalid', `${owner} owns this note and cannot be removed from it.`);
      const skipped = [...add.filter((e) => current.has(e)).map((e) => `${e} already has it`), ...remove.filter((e) => !current.has(e)).map((e) => `${e} did not have it`)];
      if (!toAdd.length && !toRemove.length) return { summary: skipped.join('; '), nodes: [], created: [], notes: [view.id] };
      const what = [toAdd.length ? `share with ${toAdd.join(', ')}` : '', toRemove.length ? `stop sharing with ${toRemove.join(', ')}` : ''].filter(Boolean).join(' and ');
      this.#confirm(opts.confirmed, [`This will ${what} "${title}".${toAdd.length ? ' They get the note in their Keep, can edit it, and Google emails them about it.' : ''}`], {
        note: candidate(view),
        add: toAdd,
        remove: toRemove,
      });
      return {
        summary: `${what[0]!.toUpperCase()}${what.slice(1)}: "${title}"`,
        nodes: [patch(this.#raw(view.id), { shareRequests: [...toAdd.map((email) => ({ email, type: 'WR' as const })), ...toRemove.map((email) => ({ email, type: 'RM' as const }))] })],
        created: [],
        notes: [view.id],
        details: skipped.length ? { skipped } : undefined,
        shared: { added: toAdd, removed: toRemove },
        verify: () => {
          const now = new Set((this.views.get(view.id)?.collaborators ?? []).map((c) => c.email.toLowerCase()));
          return [
            ...toAdd.filter((e) => !now.has(e)).map((e) => `Keep has not listed ${e} yet. Google may still be processing the invitation; check with keep_get in a moment.`),
            ...toRemove.filter((e) => now.has(e)).map((e) => `Keep still lists ${e}. Check with keep_get in a moment.`),
          ];
        },
      };
    });
  }

  // ---------------------------------------------------------------- history

  async history(limit = 20) {
    const entries = (await this.#journal?.entries()) ?? [];
    // A change to a note that is hidden now is listed without its title or id.
    const hidden = (id: string) => {
      const view = this.views.get(id);
      return !!view && this.policy.isHidden(view);
    };
    return entries
      .slice(-limit)
      .reverse()
      .map((e) => ({
        id: e.id,
        at: e.at,
        tool: e.tool,
        summary: e.noteIds.some(hidden) ? 'A change to a note that is hidden from the assistant' : e.summary,
        notes: e.noteIds.filter((id) => !hidden(id)),
        undone: !!e.undone,
        undoOf: e.undoOf,
      }));
  }

  /** The entries the next `count` undos revert, newest first. Fixed ids, so each one is undone once. */
  async undoTargets(count: number): Promise<string[]> {
    if (!this.#journal) throw new UserError('unsupported', 'Undo needs the journal, which is off.');
    return [...(await this.#journal.entries())]
      .reverse()
      .filter((e) => !e.undone && !e.undoOf && e.tool !== 'keep_undo')
      .slice(0, count)
      .map((e) => e.id);
  }

  /**
   * Undo one journal entry (default: the latest that is not undone and is not
   * itself an undo). An undo is a change like any other and follows the same
   * rules: nothing goes back onto a note the model may not change now, content
   * put back into a note other people can read now asks first, nobody is
   * invited again without asking (nor at all while sharing is off), and only
   * what the entry itself did to labels is reverted.
   */
  async undo(id?: string, opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    if (!this.#journal) throw new UserError('unsupported', 'Undo needs the journal, which is off.');
    const entries = await this.#journal.entries();
    // By default the latest change that is not itself an undo: undoing twice
    // reverts two changes, it does not redo the first one. Journals written
    // before undo entries carried undoOf are told apart by their tool.
    const entry = id ? entries.find((e) => e.id === id) : [...entries].reverse().find((e) => !e.undone && !e.undoOf && e.tool !== 'keep_undo');
    if (!entry) throw new UserError('not_found', id ? `No journal entry ${id} (entries are kept ${this.policy.opts.journalDays} days).` : 'There is nothing to undo.');
    if (entry.undone) throw new UserError('invalid', `Entry ${entry.id} was already undone.`);
    if (entry.tool === 'keep_delete_permanently' || entry.tool === 'keep_empty_trash') throw new UserError('unsupported', 'Notes deleted forever cannot be restored.');
    return this.#mutate('keep_undo', () => {
      // The rules of any other change: nothing goes back onto a note the model may not change now.
      const touched = new Set(entry.noteIds);
      for (const n of entry.before) touched.add(n.parentId && n.parentId !== 'root' ? n.parentId : n.id);
      for (const noteId of touched) {
        const view = this.views.get(noteId);
        const block = view && this.policy.writeBlock(view, (created) => this.#createdByServer.has(created));
        if (!view || !block) continue;
        if (this.policy.isHidden(view)) throw new UserError('protected', 'This change cannot be undone here: it touched a note that is hidden from the assistant now.');
        throw new UserError('protected', `Cannot undo: "${view.title || view.id}" ${block}`);
      }
      const nodes: RawNode[] = [];
      const warnings: string[] = [];
      const created: string[] = [];
      // Removed items come back with new ids; nesting follows them through this map.
      const remap = new Map<string, string>();
      const recreated: { item: RawNode; superId: string | null | undefined }[] = [];
      // Notes that get a title, text or items back: whoever reads them now sees that.
      const content = new Set<string>();
      const invited: { email: string; noteId: string }[] = [];
      const noteOf = (n: RawNode) => (n.parentId && n.parentId !== 'root' ? n.parentId : n.id);
      for (const before of entry.before) {
        const current = this.engine.get(before.id);
        if (current && entry.tool === 'keep_share') {
          // Only the people this change touched go back: whoever it added is
          // removed, whoever it removed is invited again. Never the owner or
          // this account, and never people added since by other means.
          const me = this.email.toLowerCase();
          const people = (n: RawNode) => new Set((n.roleInfo ?? []).filter((r) => r.role !== 'O').map((r) => r.email?.toLowerCase()).filter((e): e is string => !!e && e !== me));
          const now = people(current);
          const was = people(before);
          const added = entry.shared?.added ?? [...now].filter((e) => !was.has(e));
          const removed = entry.shared?.removed ?? [...was].filter((e) => !now.has(e));
          const requests = [...added.filter((e) => now.has(e)).map((email) => ({ email, type: 'RM' as const })), ...removed.filter((e) => !now.has(e)).map((email) => ({ email, type: 'WR' as const }))];
          for (const r of requests) if (r.type === 'WR') invited.push({ email: r.email, noteId: current.id });
          if (requests.length) nodes.push(patch(current, { shareRequests: requests }));
          continue;
        }
        if (current) {
          const differs = (k: 'title' | 'text') => k in before && (before[k] ?? '') !== (current[k] ?? '');
          if (differs('title') || differs('text')) content.add(noteOf(current));
          nodes.push(patch(current, restorableFields(before)));
          continue;
        }
        const parent = before.parentId ? this.engine.get(before.parentId) : undefined;
        if (before.type === 'LIST_ITEM' && parent) {
          const item = newItem(parent, before.text ?? '', { sortValue: before.sortValue ?? '0', checked: before.checked, superListItemId: null });
          remap.set(before.id, item.id);
          recreated.push({ item, superId: before.superListItemId });
          nodes.push(item);
          created.push(item.id);
          content.add(parent.id);
        } else warnings.push(`Could not restore "${before.title ?? before.text ?? before.id}": it no longer exists.`);
      }
      // Inviting someone again sends them the note as it is now, and an email.
      const invites = [...new Set(invited.map((i) => i.email))];
      const sharedNote = invited.length ? this.views.get(invited[0]!.noteId) : undefined;
      const sharedTitle = sharedNote?.title || '(untitled)';
      if (invites.length && !this.policy.enabled('sharing'))
        throw new UserError(
          'unsupported',
          `Undoing this would invite ${invites.join(', ')} to "${sharedTitle}" again, and sharing notes is turned off in SuperKeep. The user can share the note again in Google Keep, or turn sharing on ("Allow sharing notes" in Claude Desktop, --enable sharing elsewhere).`,
        );
      for (const { item, superId } of recreated) {
        if (!superId) continue;
        const kept = this.engine.get(superId) && !entry.created.includes(superId) ? superId : undefined;
        item.superListItemId = remap.get(superId) ?? kept ?? null;
      }
      for (const createdId of entry.created) {
        const current = this.engine.get(createdId);
        if (!current) continue;
        if (current.parentId === 'root') nodes.push(patch(current, { timestamps: { ...current.timestamps, trashed: keepTime() } }));
        else if (!entry.created.includes(current.parentId ?? '')) nodes.push(patch(current, { timestamps: { ...current.timestamps, deleted: keepTime() } }));
      }
      const labels = this.#undoLabels(entry, touched, warnings);

      const shown = [...touched].map((noteId) => this.views.get(noteId)).filter((v): v is NoteView => !!v);
      const others = this.#seenByOthers(
        shown.filter((v) => content.has(v.id)),
        'the earlier content put back',
      );
      this.#confirm(
        opts.confirmed,
        [
          touched.size > this.policy.opts.confirm.notes && `This undoes a change to ${touched.size} notes.`,
          others.reason,
          invites.length > 0 && `This invites ${invites.join(', ')} to "${sharedTitle}" again. They get the note in their Keep, can edit it, and Google emails them about it.`,
          labels?.reason,
        ],
        {
          undo: entry.summary,
          entry: entry.id,
          notes: shown.map(candidate),
          ...(others.sharedWith ? { sharedWith: others.sharedWith } : {}),
          ...(invites.length ? { invite: invites } : {}),
          ...(labels?.changes.length ? { labels: labels.changes } : {}),
        },
      );
      if (!nodes.length && !labels?.labels && warnings.length) throw new UserError('conflict', `Nothing was undone. ${warnings.join(' ')}`);
      return {
        summary: `Undid: ${entry.summary}`,
        nodes,
        labels: labels?.labels,
        created,
        notes: entry.noteIds.filter((n) => this.engine.get(n)),
        verify: () => warnings,
        undoOf: entry.id,
      };
    });
  }

  /**
   * The labels an undo sends back, reverting only what the entry itself did:
   * labels it created are deleted, labels it renamed get their old name back,
   * labels it deleted come back. Labels made or changed since are left alone,
   * and a label SuperKeep's privacy settings use is never touched.
   */
  #undoLabels(entry: JournalEntry, touched: Set<string>, warnings: string[]): { labels: RawLabel[] | undefined; changes: string[]; reason: string | undefined } | undefined {
    if (!entry.labelsBefore) return undefined;
    if (!entry.labelsAfter) {
      // Recorded before SuperKeep kept what a change wrote to labels: telling
      // its labels from ones made since would be a guess.
      if (entry.tool === 'keep_manage_labels' || entry.tool === 'keep_delete_label')
        throw new UserError(
          'unsupported',
          'This label change was recorded by an older version of SuperKeep, which did not keep enough to undo it safely. Change the labels with keep_manage_labels or keep_delete_label instead.',
        );
      warnings.push('Labels this change created were left as they are: it was recorded by an older version of SuperKeep. Delete them with keep_delete_label if they are not wanted.');
      return undefined;
    }
    const live = (ls: RawLabel[]) => new Map(ls.filter((l) => !isSet(l.timestamps?.deleted)).map((l) => [l.mainId, l]));
    const before = live(entry.labelsBefore);
    const after = live(entry.labelsAfter);
    const now = this.engine.state.labels;
    const send = new Map<string, RawLabel>();
    const changes: string[] = [];
    let losing = 0;
    const privacy = (...names: string[]) => {
      const hit = names.find((n) => this.policy.isPolicyLabel(n));
      if (hit) throw new UserError('protected', `Cannot undo: it would change the label "${hit.trim()}", which SuperKeep's privacy settings use. Change it in Google Keep if needed.`);
    };
    const taken = (name: string, id: string) => [...now.values()].some((l) => l.mainId !== id && fold(l.name) === fold(name));

    for (const [id] of after) {
      if (before.has(id)) continue;
      const current = now.get(id);
      if (!current) continue; // deleted since
      privacy(current.name);
      // Notes outside this change that got the label since would lose it.
      losing += this.#labelBlock(current, 'deleted').filter((v) => !touched.has(v.id)).length;
      send.set(id, { ...current, timestamps: { ...current.timestamps, deleted: keepTime(), updated: keepTime() } });
      changes.push(`delete "${current.name}"`);
    }
    for (const [id, old] of before) {
      const set = after.get(id);
      const current = now.get(id);
      if (set) {
        if (set.name === old.name || !current) continue;
        if (current.name !== set.name) {
          warnings.push(`The label "${current.name}" was renamed again since, so it keeps that name.`);
          continue;
        }
        privacy(current.name, old.name);
        if (taken(old.name, id)) {
          warnings.push(`The label "${current.name}" keeps its name: another label is called "${old.name}" now.`);
          continue;
        }
        this.#labelBlock(current, 'renamed');
        send.set(id, { ...current, name: old.name, timestamps: { ...current.timestamps, updated: keepTime() } });
        changes.push(`rename "${current.name}" back to "${old.name}"`);
      } else {
        if (current) continue; // back already
        privacy(old.name);
        if (taken(old.name, id)) {
          warnings.push(`The label "${old.name}" was not brought back: another label has that name now.`);
          continue;
        }
        this.#labelBlock(old, 'brought back');
        send.set(id, { ...old, timestamps: { ...old.timestamps, deleted: undefined, updated: keepTime() } });
        changes.push(`bring back "${old.name}"`);
      }
    }
    if (!send.size) return { labels: undefined, changes, reason: undefined };
    const labels = [...[...now.values()].map((l) => send.get(l.mainId) ?? l), ...[...send.values()].filter((l) => !now.has(l.mainId))];
    return { labels, changes, reason: losing ? `${losing} note${losing === 1 ? '' : 's'} would lose a label this change created.` : undefined };
  }

  // ---------------------------------------------------------------- storage

  #scheduleSave() {
    if (!this.#snapshot || this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = undefined;
      void this.flush();
    }, 1500);
    this.#saveTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = undefined;
    await this.#snapshot?.save(this.engine.state).catch(() => {});
  }
}

// ------------------------------------------------------------------ helpers

const newEntryId = () => randomBytes(4).toString('hex');

/** Why something outside SuperKeep failed, in words safe to show: nothing that looks like a credential. */
const why = (err: unknown) => scrubSecrets(err instanceof Error ? err.message : String(err));

const SHARE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function checkColor(color: string) {
  if (!(COLORS as readonly string[]).includes(color.toUpperCase())) throw new UserError('invalid', `Unknown color "${color}". Use one of: ${COLORS.join(', ').toLowerCase()}.`);
}

/** "- [x] milk", "[ ] bread", "☑ eggs" → text and checked state; plain lines stay unchecked. */
export function parseChecklistLine(line: string): { text: string; checked: boolean } {
  const box = line.match(/^\s*(?:[-*+]\s+)?\[([ xX])\]\s*(.*)$/);
  if (box) return { text: box[2]!.trim(), checked: box[1] !== ' ' };
  const glyph = line.match(/^\s*([☐☑✅✔✓])\s*(.*)$/u);
  if (glyph) return { text: glyph[2]!.trim(), checked: glyph[1] !== '☐' };
  return { text: line.trim().replace(/^[-*+•]\s+/, ''), checked: false };
}

function describeUpdate(input: UpdateInput): string {
  const parts: string[] = [];
  if (input.kind) parts.push(`converted to ${input.kind === 'list' ? 'checklist' : 'text note'}`);
  if (input.title !== undefined) parts.push('title');
  if (input.text) parts.push(`text (${input.text.mode})`);
  if (input.color) parts.push(`color ${input.color.toLowerCase()}`);
  if (input.pinned !== undefined) parts.push(input.pinned ? 'pinned' : 'unpinned');
  if (input.archived !== undefined) parts.push(input.archived ? 'archived' : 'unarchived');
  if (input.trashed !== undefined) parts.push(input.trashed ? 'moved to trash' : 'restored from trash');
  if (input.labels) parts.push('labels');
  return parts.join(', ') || 'nothing';
}

/** Items for a list. `indent` attaches an item to the nearest top-level item above it. */
function buildItems(parent: RawNode, items: NewItemInput[], sortValues: string[], parentForFirstIndent: string | undefined, warnings: string[]): RawNode[] {
  const out: RawNode[] = [];
  let lastTop = parentForFirstIndent;
  items.forEach((input, k) => {
    let superId: string | null = null;
    if (input.indent) {
      if (!lastTop) throw new UserError('invalid', `"${input.text}" cannot be indented: there is no item above it.`);
      superId = lastTop;
    }
    const node = newItem(parent, input.text, { sortValue: sortValues[k]!, checked: input.checked, superListItemId: superId });
    out.push(node);
    if (!input.indent) lastTop = node.id;
  });
  // Keep's rule: a checked parent with an unchecked child is not kept checked.
  for (const node of out) {
    if (!node.checked) continue;
    const kids = out.filter((c) => c.superListItemId === node.id);
    if (kids.some((c) => !c.checked)) {
      node.checked = false;
      warnings.push(`"${node.text}" was left unchecked: Keep only keeps a parent checked when all its indented items are checked.`);
    }
  }
  return out;
}

/** Fields undo puts back. Everything else stays as the server has it now. */
function restorableFields(before: RawNode): Partial<RawNode> {
  const out: Partial<RawNode> = {};
  for (const key of ['type', 'title', 'text', 'checked', 'color', 'isPinned', 'isArchived', 'labelIds', 'sortValue', 'superListItemId'] as const) {
    if (key in before) (out as Record<string, unknown>)[key] = structuredClone(before[key]);
  }
  out.timestamps = { trashed: before.timestamps?.trashed ?? EPOCH };
  return out;
}
