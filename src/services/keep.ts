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
  topNoteSortValue,
  type NoteView,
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
import { Checklist, checkRule, type Spot } from './checklist.ts';
import { UserError, needsSignIn, requireConfirm } from './errors.ts';
import type { ExportSource } from './export.ts';
import type { ImageFile } from './image.ts';
import { runSearch, type SearchParams, type SearchResult } from './query.ts';
import { candidate, resolveItem, resolveNote } from './resolve.ts';
import { reached, revertNode, undoableCopy } from './revert.ts';
import { versionFromHtml, type VersionContent } from './revision-html.ts';
import { applyTextChange, clip, type TextChange } from './text.ts';
import { changeOf, currentIds, itemsAround, undoList, type Change } from './undo.ts';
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
  /** Ids of the items the change wrote, for a result that shows only those of a long list. */
  written?: string[] | undefined;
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

/** Where items go: next to another one, by id or text. */
export type ItemPlacementInput = Spot;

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
  moved?: JournalEntry['moved'];
  recreated?: JournalEntry['recreated'];
  /** An undo: the journal entry it reverts. */
  undoOf?: string | undefined;
  /** Notes trashed and items removed, to count once Keep has the change. */
  counts?: Tally[] | undefined;
}

/** Finds an item by id or text. Without `item` when an earlier change of the call took it out of the list. */
type ItemFinder = (ref: string) => { id: string; item: RawNode | undefined };

/** The checklist items are moving to. */
interface OtherList {
  view: NoteView;
  list: Checklist;
  find: ItemFinder;
}

/** What a change adds to the running count of notes trashed or items removed. */
interface Tally {
  kind: 'trash' | 'items';
  n: number;
  /** Past the limit, so the user is asked. The count starts over after that yes. */
  ask: string | undefined;
}

/** A change as it goes to Keep, with what was there before it. */
interface Sent {
  tool: string;
  plan: Plan;
  before: RawNode[];
  labelsBefore: RawLabel[] | undefined;
}

const MAX_LABELS = 50;
/** Notes sent to the trash and items removed are counted over this window, not only per call. */
const RECENT_MS = 10 * 60_000;
const MAX_LABEL_LENGTH = 50;
const IDEMPOTENCY_TTL_MS = 3600_000;
/** Longest text an error carries back, so a long note does not flood the answer. */
const ERROR_TEXT_CAP = 12_000;
const textHash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const seenKey = (v: NoteView) => textHash(v.kind === 'list' ? v.items.map((i) => `${i.checked}${i.text}`).join('\n') : v.text);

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
  /** A change nobody could check: Keep may have it. */
  #unconfirmed: Sent | undefined;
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

  /**
   * Notes sent to the trash and items removed a few at a time add up: past
   * the limit in one change, or within a few minutes, the user is asked.
   */
  #tally(kind: 'trash' | 'items', n: number): Tally {
    const limit = kind === 'trash' ? this.policy.opts.confirm.notes : this.policy.opts.confirm.itemsRemoved;
    const recent = this.#recentCount(kind);
    const s = n === 1 ? '' : 's';
    const say = (what: string) => (kind === 'trash' ? `This moves ${what} note${s} to the trash` : `This removes ${what} item${s}`);
    const ask = n > limit ? `${say(String(n))}.` : n > 0 && recent + n > limit ? `${say(`${n} more`)}, after ${recent} in the last 10 minutes.` : undefined;
    return { kind, n, ask };
  }

  /** Once Keep has the change. */
  #count({ kind, n, ask }: Tally): void {
    if (ask) this.#recent.set(kind, []);
    else this.#recent.set(kind, [...(this.#recent.get(kind) ?? []), ...Array<number>(n).fill(this.#now())]);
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
      await this.engine.exclusive(() => this.#sync());
      this.#lastError = undefined;
      this.#needsSignIn = false;
      this.#scheduleSave();
    } catch (err) {
      this.#lastError = why(err);
      this.#needsSignIn = needsSignIn(err);
      if (!this.engine.state.lastSyncAt) throw err; // nothing cached to fall back on
    }
  }

  /** Brings the newest copy. Like everything that calls the engine directly, with the engine locked. */
  async #pull(): Promise<void> {
    const delta = await this.engine.syncUnlocked();
    this.views.update(this.engine.state, delta); // read after the sync: a full one replaces the state
  }

  async #sync(): Promise<void> {
    await this.#pull();
    // A write nobody could check when it was made turns out to be in Keep: it goes to the history too.
    const late = this.#unconfirmed;
    this.#unconfirmed = undefined;
    if (late && this.#arrived(late)?.arrived) await this.#journalPlan(late, [], late.plan.nodes.filter((n) => !isSet(n.timestamps?.deleted)));
  }

  /** Views the model may see. */
  visible(): NoteView[] {
    return [...this.views.views.values()].filter((v) => !this.policy.isHidden(v));
  }

  isUntrusted(v: NoteView): boolean {
    return this.policy.isUntrusted(v, this.email);
  }

  resolve(ref: string, opts: { exact?: boolean } = {}): NoteView {
    return resolveNote(ref, this.visible(), opts);
  }

  /** Remember what text the model has seen, to guard `replace`. */
  markSeen(views: NoteView[]): void {
    for (const v of views) this.#seen.set(v.id, seenKey(v));
  }

  search(params: SearchParams): NoteView[] {
    return this.find(params).notes;
  }

  /** Like search, and says when no note has every word of the query. */
  find(params: SearchParams): SearchResult {
    return runSearch(this.visible(), this.views.index, params);
  }

  /**
   * Labels named in SuperKeep's settings that do not exist in Keep, so the
   * setting does nothing: a typo in the label to hide would show those notes.
   */
  unknownPolicyLabels(): string[] {
    const existing = new Set([...this.engine.state.labels.values()].map((l) => fold(l.name).trim()));
    const { hideLabels, protectLabels, scopeLabel } = this.policy.opts;
    return [...new Set([...hideLabels, ...protectLabels, ...(scopeLabel ? [scopeLabel] : [])])].filter((name) => !existing.has(fold(name).trim()));
  }

  overview() {
    const all = this.visible();
    const active = all.filter((v) => !v.trashed);
    const labelCounts = new Map<string, number>();
    for (const v of active) for (const l of v.labels) labelCounts.set(l, (labelCounts.get(l) ?? 0) + 1);
    for (const l of this.#shownLabels()) if (!labelCounts.has(l.name)) labelCounts.set(l.name, 0);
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

  /** The notes to change, each once however many times it was named. */
  #writables(refs: string[], opts: { exact?: boolean } = {}): NoteView[] {
    return [...new Map(refs.map((r) => this.#writable(r, opts)).map((v) => [v.id, v])).values()];
  }

  #writable(ref: string, opts: { exact?: boolean } = {}): NoteView {
    const view = this.resolve(ref, opts);
    const block = this.policy.writeBlock(view, (id) => this.#createdByServer.has(id));
    if (block) throw new UserError(this.policy.opts.readOnly ? 'read_only' : 'protected', block);
    return view;
  }

  /**
   * One question per change. `reasons` are the sentences that say why it needs
   * the user's yes; with none it goes ahead. A yes given for a preview counts
   * only while the change still matches that preview and what it `covers`.
   */
  #confirm(confirmed: Confirmed, reasons: (string | false | undefined)[], preview: Record<string, unknown>, covers?: unknown) {
    const why = reasons.filter((r): r is string => !!r);
    if (why.length) requireConfirm(confirmed, why.join(' '), preview, covers);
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

  /** Labels to list. One that hides its notes stays out: it would look unused, ready to be deleted. */
  #shownLabels(among: Iterable<RawLabel> = this.engine.state.labels.values()): RawLabel[] {
    return [...among].filter((l) => !this.policy.isHidingLabel(l.name));
  }

  #labelNamed(name: string, among: Iterable<RawLabel> = this.engine.state.labels.values()): RawLabel | undefined {
    const wanted = fold(name.trim());
    return [...among].find((l) => fold(l.name.trim()) === wanted);
  }

  #labelIds(names: string[], createMissing: boolean | undefined, newLabels: RawLabel[]): string[] {
    const byName = new Map<string, RawLabel>();
    for (const l of [...this.engine.state.labels.values(), ...newLabels]) byName.set(fold(l.name.trim()), l);
    const missing: string[] = [];
    const ids: string[] = [];
    for (const name of names) {
      const label = byName.get(fold(name.trim()));
      if (label) ids.push(label.mainId);
      else missing.push(name.trim());
    }
    if (missing.length && !createMissing)
      throw new UserError('not_found', `Unknown label${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Set create_missing_labels: true to create them.`, {
        existingLabels: this.#shownLabels().map((l) => l.name),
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
    if (this.#labelNamed(name, existing)) throw new UserError('invalid', `A label named "${name}" already exists.`);
    if (existing.length + 1 > MAX_LABELS) throw new UserError('limit', `Keep allows at most ${MAX_LABELS} labels.`);
  }

  /** The write pipeline. See the comment at the top of this file. */
  async #mutate(tool: string, build: () => Plan | Promise<Plan>): Promise<MutationResult> {
    if (this.policy.opts.readOnly) throw new UserError('read_only', 'SuperKeep is running in read-only mode.');
    await this.#learnCreated();
    return this.engine.exclusive(async () => {
      await this.#sync();
      const plan = await build();
      if (!plan.nodes.length && !plan.labels) {
        const warnings = plan.undoOf ? [...(plan.verify?.() ?? [])] : [];
        // An undo with nothing left to do still counts as done, or keep_undo would stop at it forever.
        const journalId = plan.undoOf ? await this.#journalPlan({ tool, plan, before: [], labelsBefore: undefined }, warnings) : undefined;
        return { journalId, summary: plan.undoOf ? plan.summary : `Nothing to change: ${plan.summary}`, notes: this.#shown(plan.notes), warnings, details: plan.details };
      }
      const change: Sent = {
        tool,
        plan: { ...plan, labels: plan.labels?.map((l) => structuredClone(l)) },
        before: plan.nodes.map((n) => this.engine.get(n.id)).filter((n): n is RawNode => !!n).map((n) => structuredClone(n)),
        labelsBefore: plan.labels ? [...this.engine.state.labels.values()].map((l) => structuredClone(l)) : undefined,
      };
      const read = new Set(plan.notes.filter((id) => this.#hasRead(id)));

      let refused: WriteOutcome['failed'] = [];
      const unsaved: string[] = [];
      try {
        const outcome = await this.engine.writeUnlocked(plan.nodes, plan.labels);
        this.views.update(this.engine.state, outcome.delta);
        refused = outcome.failed;
        await this.#pull();
      } catch (err) {
        if (err instanceof UserError) throw err;
        // The request may have reached Google even though the answer did not
        // come back. Look before answering, so a retry never duplicates.
        const reason = why(err);
        const unknown = () => {
          this.#unconfirmed = change;
          return new UserError('not_saved', `Could not confirm whether Keep saved the change (${reason}). Check the note with keep_get before trying again.`);
        };
        try {
          await this.#pull();
        } catch {
          throw unknown();
        }
        const seen = this.#arrived(change);
        if (!seen) throw unknown();
        if (!seen.arrived) throw new UserError('not_saved', `Keep did not save the change (${reason}). Nothing changed; it is safe to try again.`);
        if (seen.missing.length) unsaved.push(`Keep did not save the change to ${named(seen.missing)}.`);
      }
      const status = [...new Set(refused.map((f) => f.status))].join(', ');
      if (refused.length && this.#arrived(change)?.arrived === 0) throw new UserError('not_saved', `Keep did not save the change (${status}). Nothing changed.`, { results: refused });

      const warnings = [...(plan.verify?.() ?? []), ...(refused.length ? [] : [...unsaved, ...this.#verifyNodes(plan)])];
      // An undo Keep refused in part is not done: its entry stays, to be undone again.
      const journalId = await this.#journalPlan(refused.length ? { ...change, plan: { ...change.plan, undoOf: undefined } } : change, warnings);
      this.#scheduleSave();
      if (refused.length) {
        // Keep answered, and refused part of it. Whatever it did save is in the
        // journal already, so it can be reverted.
        const next = !journalId ? '' : plan.undoOf ? ' Call keep_undo again to undo the rest.' : ` keep_undo with id ${journalId} reverts what was saved.`;
        throw new UserError('not_saved', `Keep did not save all of the change (${status}). Check the notes with keep_get before trying again.${next}`, {
          results: refused,
          ...(journalId ? { journal_id: journalId } : {}),
        });
      }
      const notes = this.#shown(plan.notes);
      // Who had read a note knows it after changing it, except when undo brings back what it said once.
      if (!plan.undoOf) this.markSeen(notes.filter((v) => read.has(v.id) || plan.created.includes(v.id)));
      return { journalId, summary: plan.summary, notes, warnings, details: plan.details, written: plan.nodes.map((n) => n.id) };
    });
  }

  /** The model has read all of the note's text as it is now, or there is none. */
  #hasRead(id: string): boolean {
    const v = this.views.get(id);
    return !!v && ((v.kind === 'note' && !v.text) || this.#seen.get(id) === seenKey(v));
  }

  /** A change Keep has goes to the journal, and into the count of what was removed lately. `after`: the nodes as the change left them. */
  #journalPlan({ tool, plan, before, labelsBefore }: Sent, warnings: string[], after = plan.nodes.map((n) => this.engine.get(n.id)).filter((n): n is RawNode => !!n)): Promise<string | undefined> {
    for (const tally of plan.counts ?? []) this.#count(tally);
    const there = (id: string) => !!this.engine.get(id);
    const kept = (map: Record<string, string> | undefined) => {
      const entries = Object.entries(map ?? {}).filter(([, to]) => there(to));
      return entries.length ? Object.fromEntries(entries) : undefined;
    };
    const [moved, recreated] = [kept(plan.moved), kept(plan.recreated)];
    return this.#record(
      {
        tool,
        summary: plan.summary,
        noteIds: plan.notes,
        before,
        after: after.map(undoableCopy),
        created: plan.created,
        labelsBefore,
        ...(plan.labels ? { labelsAfter: plan.labels } : {}),
        ...(plan.shared ? { shared: plan.shared } : {}),
        ...(moved ? { moved } : {}),
        ...(recreated ? { recreated } : {}),
        ...(plan.undoOf ? { undoOf: plan.undoOf } : {}),
      },
      warnings,
    );
  }

  /**
   * Writes a change to the journal and returns its id. The change is in Keep
   * already, so a journal that cannot be written is a warning: an error would
   * read as "not done", and the model would do it twice.
   */
  async #record(change: Omit<JournalEntry, 'id' | 'at'>, warnings: string[]): Promise<string | undefined> {
    for (const id of change.created) this.#createdByServer.add(id);
    if (!this.#journal) return undefined;
    const entry: JournalEntry = { id: newEntryId(), at: new Date(this.#now()).toISOString(), ...change };
    try {
      await this.#journal.append(entry);
      return entry.id;
    } catch (err) {
      warnings.push(`The change is saved in Keep, but SuperKeep could not add it to its history (${why(err)}), so keep_undo cannot revert it.`);
      return undefined;
    }
  }

  /** What Keep did not create, or did not delete, although it answered that it did. */
  #verifyNodes(plan: Plan): string[] {
    const created = new Set(plan.created);
    // Of a whole note that is missing, the note says it all.
    const missing = plan.nodes.filter((n) => created.has(n.id) && !this.engine.get(n.id) && !(created.has(n.parentId ?? '') && !this.engine.get(n.parentId!)));
    const still = plan.nodes.filter((n) => isSet(n.timestamps?.deleted) && this.engine.get(n.id));
    return [...(missing.length ? [`Keep did not keep ${named(missing)}.`] : []), ...(still.length ? [`Keep did not remove ${named(still)}.`] : [])];
  }

  /**
   * How many parts of a change Keep has, and which changed nodes it has not.
   * Undefined when nothing in it could tell.
   */
  #arrived({ plan, before, labelsBefore }: Sent): { arrived: number; missing: RawNode[] } | undefined {
    const was = new Map(before.map((n) => [n.id, n]));
    let arrived = 0;
    let absent = 0;
    const missing: RawNode[] = [];
    for (const n of plan.nodes) {
      const old = was.get(n.id);
      const now = this.engine.get(n.id);
      const deleted = isSet(n.timestamps?.deleted);
      let here: boolean | undefined;
      if (deleted) here = !now;
      else if (!old) here = !!now;
      else if (!now) here = false;
      else if (n.shareRequests?.length) {
        const people = (node: RawNode) => new Set((node.roleInfo ?? []).map((r) => r.email?.toLowerCase()));
        here = n.shareRequests.some(({ email }) => people(old).has(email.toLowerCase()) !== people(now).has(email.toLowerCase()));
      } else here = reached(old, n, now);
      if (here) arrived++;
      else if (here === false) {
        absent++;
        if (old && !deleted) missing.push(n);
      }
    }
    if (plan.labels) {
      const names = (ls: Iterable<RawLabel>) => new Map([...ls].filter((l) => !isSet(l.timestamps?.deleted)).map((l) => [l.mainId, l.name]));
      const [old, wanted, now] = [names(labelsBefore ?? []), names(plan.labels), names(this.engine.state.labels.values())];
      for (const id of new Set([...old.keys(), ...wanted.keys()])) {
        if (old.get(id) === wanted.get(id)) continue;
        if (now.get(id) === old.get(id)) absent++;
        else arrived++;
      }
    }
    return arrived || absent ? { arrived, missing } : undefined;
  }

  async create(input: CreateInput): Promise<MutationResult> {
    if (input.idempotencyKey) {
      const hit = this.#idempotency.get(input.idempotencyKey);
      if (hit && this.#now() - hit.at < IDEMPOTENCY_TTL_MS) {
        if (this.views.get(hit.noteId)) return { journalId: undefined, summary: 'Already created (same idempotency_key).', notes: this.#shown([hit.noteId]), warnings: [] };
      }
    }
    if (input.color) checkColor(input.color);
    // Keep's own apps throw empty notes away. Here it usually means the content went under a wrong name.
    if (!input.title?.trim() && !input.text?.trim() && !input.items?.length) throw new UserError('invalid', 'This note would be empty: give a title, text or items.');
    if (input.text?.trim() && input.items?.length)
      throw new UserError('invalid', 'A note has text or items, not both. Put the text in the title or as the first item, or make two notes.');
    const text = lines(input.text ?? '');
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
        const items = input.items?.length ? input.items : text.split('\n').map(parseChecklistLine).filter((l) => l.text);
        const list = new Checklist([]);
        list.add(buildItems(top, items, undefined, warnings), 0);
        nodes.push(...list.items);
      } else {
        if (input.items?.length) throw new UserError('invalid', 'Text notes take `text`; use kind: "list" for items.');
        nodes.push(newItem(top, text, { sortValue: String(1n << 20n) }));
      }
      if (key) this.#idempotency.set(key, { noteId: top.id, at: this.#now() });
      return {
        summary: `Created ${input.kind} "${top.title || '(untitled)'}"`,
        nodes,
        labels: newLabels.length ? [...this.engine.state.labels.values(), ...newLabels] : undefined,
        created: nodes.map((n) => n.id),
        notes: [top.id],
        verify: () => [...warnings, ...this.#verifyCreated(nodes)],
      };
    });
    return result;
  }

  #verifyCreated([top, ...body]: RawNode[]): string[] {
    const v = this.views.get(top!.id);
    if (!v) return ['Keep accepted the note but it does not appear after syncing again. Check keep_search in a moment.'];
    const out: string[] = [];
    if (v.title !== (top!.title ?? '')) out.push(differs('the title', v.title, top!.title ?? ''));
    for (const item of body) {
      const got = this.engine.get(item.id);
      if (!got) continue; // #verifyNodes says so
      if ((got.text ?? '') !== (item.text ?? '')) out.push(differs(v.kind === 'list' ? 'an item' : 'the text', got.text ?? '', item.text ?? ''));
      if (!!got.checked !== !!item.checked) out.push(`Keep stored "${clip(item.text ?? '', 60)}" as ${got.checked ? 'checked' : 'unchecked'}.`);
    }
    return out;
  }

  async update(refs: string[], input: UpdateInput, opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    if (!refs.length) throw new UserError('invalid', 'Give at least one note.');
    if (refs.length > this.policy.opts.maxBatch) throw new UserError('limit', `At most ${this.policy.opts.maxBatch} notes per call.`);
    if (input.color) checkColor(input.color);
    return this.#mutate('keep_update', () => {
      const views = this.#writables(refs, { exact: input.trashed === true });
      if (input.text && views.length > 1 && input.text.mode !== 'append' && input.text.mode !== 'prepend') throw new UserError('invalid', 'Text replace and edit work on one note at a time.');
      if (input.trashed !== false && (input.title !== undefined || input.text || input.kind)) views.forEach(notInTrash);
      const texts = new Map(input.text ? views.map((v) => [v.id, this.#newText(v, input.text!)]) : []);
      const others = input.title !== undefined || input.text !== undefined ? this.#seenByOthers(views, 'what is written') : {};
      const many = views.length > this.policy.opts.confirm.notes ? `This changes ${views.length} notes.` : undefined;
      const trashing = this.#tally('trash', input.trashed === true ? views.filter((v) => !v.trashed).length : 0);
      this.#confirm(opts.confirmed, [many ?? trashing.ask, others.reason], {
        notes: views.map(candidate),
        changes: describeUpdate(input),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.text ? (input.text.mode === 'edit' ? { find: clip(input.text.find, 1000), replace: clip(input.text.replace, 1000) } : { text: clip(input.text.value, 1000) }) : {}),
        ...(others.sharedWith ? { sharedWith: others.sharedWith } : {}),
      });
      const nodes: RawNode[] = [];
      const created: string[] = [];
      const newLabels: RawLabel[] = [];
      const expected = new Map<string, Partial<NoteView>>();
      const dropped = (input.labels?.remove ?? []).map((name) => ({ name: name.trim(), label: this.#labelNamed(name) }));
      const unknown = dropped.filter((d) => !d.label).map((d) => `"${d.name}"`);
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
          next = next.filter((id) => !dropped.some((d) => d.label?.mainId === id));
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
        const next = texts.get(view.id);
        if (next !== undefined) {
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
        counts: [trashing],
        verify: () => [
          ...(unknown.length ? [`There is no label ${unknown.join(', ')}, so none was removed.`] : []),
          ...this.#verifyFields(expected),
        ],
      };
    });
  }

  /** The text a note gets, or why it cannot get it. */
  #newText(view: NoteView, change: TextChange): string {
    if (view.kind === 'list') throw new UserError('invalid', `"${view.title || 'This note'}" is a list: use keep_add_items or keep_update_items.`);
    if (change.mode === 'replace' && !this.#hasRead(view.id)) {
      const seen = this.#seen.has(view.id);
      const whole = view.text.length <= ERROR_TEXT_CAP;
      // The answer carries the whole text, so the next call replaces a text that was read.
      if (whole) this.markSeen([view]);
      const why = seen ? 'The note changed since you last read it.' : 'Replacing all of the text needs reading it first.';
      throw new UserError('conflict', `${why} ${whole ? 'Here is its current text: if it should still be replaced, call again.' : 'Read all of it with keep_get, then call again.'}`, {
        id: view.id,
        currentText: view.text.slice(0, ERROR_TEXT_CAP),
        ...(this.isUntrusted(view) ? { untrusted: true } : {}),
      });
    }
    return lines(applyTextChange(view.text, change, this.isUntrusted(view)));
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
      const wanted = items
        .map((i) => i.text ?? '')
        .join('\n')
        .split('\n')
        .map(parseChecklistLine)
        .filter((l) => l.text);
      const list = new Checklist([]);
      list.add(buildItems(top, wanted, undefined, []), 0);
      return { nodes: [...deleted, ...list.items], created: list.items.map((n) => n.id) };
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
      const title = `"${clip(v.title || '(untitled)', 60)}"`;
      const names = (ids: string[]) => ids.map((l) => this.engine.state.labels.get(l)?.name ?? 'a deleted label').sort().join(', ') || 'none';
      for (const [k, value] of Object.entries(want)) {
        const got = (v as unknown as Record<string, unknown>)[k];
        if (k === 'labelIds') {
          if ([...v.labelIds].sort().join() !== [...(value as string[])].sort().join()) out.push(`${title}: Keep kept the labels ${names(v.labelIds)} instead of ${names(value as string[])}.`);
        } else if (k === 'title' || k === 'text') {
          if (got !== value) out.push(`${title}: ${differs(`the ${k}`, String(got), String(value))}`);
        } else if (got !== value) out.push(`${title}: Keep kept ${k} = ${JSON.stringify(got)} instead of ${JSON.stringify(value)}.`);
      }
    }
    return out;
  }

  async addItems(ref: string, items: NewItemInput[], opts: { placement?: ItemPlacementInput; dedupe?: boolean; confirmed?: Confirmed } = {}): Promise<MutationResult> {
    if (!items.length) throw new UserError('invalid', 'Give at least one item.');
    return this.#mutate('keep_add_items', () => {
      const view = this.#writable(ref);
      if (view.kind !== 'list') throw new UserError('invalid', `"${view.title || 'This note'}" is a text note: use keep_update with text.mode "append".`);
      notInTrash(view);
      const list = new Checklist(this.#items(view.id));
      const { groups, reopened, skipped } = groupNewItems(items, list, opts.dedupe ?? true);
      const added = groups.flatMap((g) => [...(g.top ? [g.top.text] : []), ...g.nested.map((i) => i.text)]);
      const others = added.length ? this.#seenByOthers([view], 'the new items') : {};
      this.#confirm(opts.confirmed, [others.reason], { note: candidate(view), add: added, ...(others.sharedWith ? { sharedWith: others.sharedWith } : {}) });

      const raw = this.#raw(view.id);
      const warnings: string[] = [];
      const fresh: RawNode[] = [];
      const put = (inputs: NewItemInput[], index: number, above: string | undefined, under?: string) => {
        const nodes = buildItems(raw, inputs, above, warnings);
        if (under) for (const n of nodes) n.superListItemId = under;
        list.add(nodes, index);
        fresh.push(...nodes);
      };
      // New nested items named together with an item already in the list go at the end of the ones nested there.
      for (const g of groups) {
        if (!g.under || !g.nested.length) continue;
        put(g.nested, list.items.findLastIndex((i) => i.id === g.under || i.superListItemId === g.under) + 1, g.under);
      }
      const rest = groups.filter((g) => !g.under);
      if (rest.length) {
        const find = this.#itemFinder(view, list);
        const { index, under } = list.place(this.#spot(opts.placement ?? 'bottom', find));
        const flat = rest.flatMap((g) => [...(g.top ? [g.top] : []), ...g.nested]);
        // Next to a nested item, plain items nest there as well. Ones that bring their own nested items cannot.
        if (under && rest.some((g) => g.top && g.nested.length)) throw new UserError('invalid', `These items have nested ones, so they cannot go among the nested items of "${list.get(under)?.text}": Keep allows one level only.`);
        put(flat, index, under ?? list.above(index), under);
      }
      const uncheckedParents = checkRule(list.items);
      return {
        summary: `Added ${added.length} item${added.length === 1 ? '' : 's'} to "${view.title || '(untitled)'}"${reopened.length ? `, unchecked ${reopened.length} already there` : ''}${skipped.length ? `, skipped ${skipped.length} duplicate${skipped.length === 1 ? '' : 's'}` : ''}`,
        nodes: [...list.changes(), ...fresh],
        created: fresh.map((n) => n.id),
        notes: [view.id],
        details: { added, reopened, skipped },
        verify: () => [...warnings, ...uncheckedParents, ...this.#verifyList(view.id, list)],
      };
    });
  }

  /**
   * Finds items of a list being changed, by id or text: as the list was when
   * the call came in, which is what the caller saw, or as it is by now.
   * Undefined when an earlier change of the same call took the item away.
   */
  #itemFinder(view: NoteView, list: Checklist): ItemFinder {
    return (ref) => {
      const now = { ...view, items: list.items.map((i) => ({ id: i.id, text: i.text ?? '', checked: !!i.checked, parentItemId: undefined, indent: 0 as const })) };
      // An exact text wins over a part of one, also when only an item changed earlier in the call has it.
      for (const [note, exact] of [[view, true], [now, true], [view, false], [now, false]] as const) {
        try {
          const { id } = resolveItem(ref, note, { exact });
          return { id, item: list.get(id) };
        } catch (err) {
          if (!(err instanceof UserError)) throw err;
        }
      }
      return this.#asRead(view, () => ({ id: resolveItem(ref, view).id, item: undefined }));
    };
  }

  /** Runs something whose error shows what a note says, marked when someone else may have written it. */
  #asRead<T>(view: NoteView, fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof UserError && err.data && this.isUntrusted(view)) throw new UserError(err.code, err.message, { ...err.data, untrusted: true });
      throw err;
    }
  }

  #spot(to: ItemPlacementInput, find: ItemFinder): Spot {
    if (typeof to === 'string') return to;
    const ref = 'after' in to ? to.after : to.before;
    const anchor = find(ref).item;
    if (!anchor) throw new UserError('invalid', `"${ref}" is no longer in the list: an earlier change of this call took it out.`);
    return 'after' in to ? { after: anchor.id } : { before: anchor.id };
  }

  /** What Keep holds of a changed list against what it should look like. */
  #verifyList(noteId: string, list: Checklist): string[] {
    const v = this.views.get(noteId);
    if (!v) return [];
    const now = new Map(v.items.map((i) => [i.id, i]));
    const out: string[] = [];
    for (const id of list.changedIds()) {
      const want = list.get(id);
      const got = now.get(id);
      if (!want || !got) continue; // #verifyNodes covers what is missing
      if (got.text !== (want.text ?? '')) out.push(differs('an item', got.text, want.text ?? ''));
      if (got.checked !== !!want.checked) out.push(`Keep kept "${clip(got.text, 60)}" ${got.checked ? 'checked' : 'unchecked'}.`);
      if (got.parentItemId !== list.parent(want)) out.push(`Keep kept "${clip(got.text, 60)}" ${got.parentItemId ? 'indented' : 'not indented'}.`);
    }
    const order = (ids: string[]) => ids.join();
    if (order(list.items.filter((i) => now.has(i.id)).map((i) => i.id)) !== order(v.items.filter((i) => list.get(i.id)).map((i) => i.id))) out.push('Keep shows the items in another order than the one asked for.');
    return out;
  }

  async updateItems(ref: string, ops: ItemOp[], bulk: { checkAll?: boolean; uncheckAll?: boolean } = {}, opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    if (!ops.length && !bulk.checkAll && !bulk.uncheckAll) throw new UserError('invalid', 'Nothing to change.');
    if (bulk.checkAll && bulk.uncheckAll) throw new UserError('invalid', 'check_all and uncheck_all are opposites: give one of them.');
    if (ops.some((op) => op.toList && op.indent)) throw new UserError('invalid', 'indent does not go with to_list: move the item first, then indent it in the other list.');
    return this.#mutate('keep_update_items', () => {
      const view = this.#writable(ref);
      if (view.kind !== 'list') throw new UserError('invalid', `"${view.title || 'This note'}" is a text note, not a list.`);
      notInTrash(view);
      const list = new Checklist(this.#items(view.id));
      const find = this.#itemFinder(view, list);
      const placed = new Set<string>();
      // Moving to another checklist: the items (with their nested items) are
      // deleted here and created there, keeping text, checked state and nesting.
      let target: OtherList | undefined;
      const arrived = new Map<string, RawNode>();

      if (bulk.checkAll || bulk.uncheckAll) for (const i of list.items) i.checked = !!bulk.checkAll;
      for (const op of ops) {
        const { id, item } = find(op.item);
        if (!item) {
          const there = arrived.get(id);
          if (!there || !op.toList) throw new UserError('invalid', `"${op.item}" is no longer in the list: an earlier change of this call moved it to another one.`);
          // It went along with the item it was nested under. What else is asked for it is done there.
          this.#sameTarget(target!, op.toList);
          edit(target!.list, there, op);
          if (op.move) target!.list.move(there, this.#spot(op.move, target!.find));
          continue;
        }
        const block = list.parent(item) ? [item] : list.family(item.id);
        edit(list, item, op);
        if (op.toList) {
          target ??= this.#moveTarget(op.toList, view);
          this.#sameTarget(target, op.toList);
          const { index, under } = target.list.place(this.#spot(op.move ?? 'bottom', target.find));
          if (under && block.length > 1) throw new UserError('invalid', `"${item.text}" has items nested under it, so it cannot go among the nested items of "${target.list.get(under)?.text}": Keep allows one level only.`);
          const parent = this.#raw(target.view.id);
          const nodes = block.map((b) => newItem(parent, b.text ?? '', { sortValue: '0', checked: b.checked }));
          nodes.forEach((n, k) => (n.superListItemId = k === 0 ? (under ?? null) : nodes[0]!.id));
          target.list.add(nodes, index);
          block.forEach((b, k) => arrived.set(b.id, nodes[k]!));
          list.remove(block);
          continue;
        }
        if (op.move) {
          list.move(item, this.#spot(op.move, find));
          placed.add(item.id);
        }
        // After the move, so "move it after Dairy and indent it" nests it under Dairy.
        if (op.indent === 'indent') list.indent(item);
        else if (op.indent === 'unindent') list.unindent(item);
      }
      const notes = [...checkRule(list.items), ...(target ? checkRule(target.list.items) : [])];

      const was = new Map(view.items.map((i) => [i.id, i]));
      const toggled = list.items.filter((i) => !!i.checked !== was.get(i.id)!.checked);
      const [check, uncheck] = [true, false].map((state) => toggled.filter((i) => !!i.checked === state).map((i) => i.text ?? ''));
      const texts = list.items.filter((i) => (i.text ?? '') !== was.get(i.id)!.text).map((i) => i.text ?? '');
      const moved = [...arrived.values()].map((n) => n.text ?? '');
      // New text in a shared list, or items arriving in one, reach the people on it.
      const renamed = texts.length ? this.#seenByOthers([view], 'the new text') : {};
      const arriving = target ? this.#seenByOthers([target.view], 'the items moved there') : {};
      const sharedWith = [...new Set([...(renamed.sharedWith ?? []), ...(arriving.sharedWith ?? [])])];
      this.#confirm(
        opts.confirmed,
        [toggled.length > this.policy.opts.confirm.itemsChecked && `This checks or unchecks ${toggled.length} items.`, renamed.reason, arriving.reason],
        {
          note: candidate(view),
          ...(check!.length ? { check } : {}),
          ...(uncheck!.length ? { uncheck } : {}),
          ...(texts.length ? { newText: texts } : {}),
          ...(target ? { toList: candidate(target.view), moved } : {}),
          ...(sharedWith.length ? { sharedWith } : {}),
        },
        list.changedIds(),
      );

      // Items that only got another number to keep the order are not "updated".
      const changedHere = list.changedIds((k) => k !== 'sortValue').filter((id) => list.get(id));
      const updated = new Set([...changedHere, ...list.changedIds().filter((id) => placed.has(id))]).size;
      const title = (v: NoteView) => `"${v.title || '(untitled)'}"`;
      return {
        summary: [
          updated > 0 || !moved.length ? `Updated ${updated} item${updated === 1 ? '' : 's'} in ${title(view)}` : '',
          moved.length ? `moved ${moved.length} item${moved.length === 1 ? '' : 's'} to ${title(target!.view)}` : '',
        ]
          .filter(Boolean)
          .join('; '),
        nodes: [...list.changes(), ...(target?.list.changes() ?? []), ...arrived.values()],
        created: [...arrived.values()].map((n) => n.id),
        moved: Object.fromEntries([...arrived].map(([from, n]) => [from, n.id])),
        notes: target ? [view.id, target.view.id] : [view.id],
        verify: () => [...notes, ...this.#verifyList(view.id, list), ...(target ? this.#verifyList(target.view.id, target.list) : [])],
      };
    });
  }

  /** The other checklist items are moving to. */
  #moveTarget(ref: string, from: NoteView): OtherList {
    const view = this.#writable(ref);
    if (view.id === from.id) throw new UserError('invalid', 'That is the same list: use move to reorder items.');
    if (view.kind !== 'list') throw new UserError('invalid', `"${view.title || 'The target'}" is a text note, not a list.`);
    notInTrash(view);
    const list = new Checklist(this.#items(view.id));
    return { view, list, find: this.#itemFinder(view, list) };
  }

  #sameTarget(target: OtherList, ref: string): void {
    if (this.resolve(ref).id !== target.view.id) throw new UserError('invalid', 'Move items to one list per call.');
  }

  async removeItems(ref: string, which: { items?: string[]; checked?: boolean }, opts: { confirmed?: Confirmed } = {}): Promise<MutationResult> {
    return this.#mutate('keep_remove_items', () => {
      const view = this.#writable(ref);
      if (view.kind !== 'list') throw new UserError('invalid', `"${view.title || 'This note'}" is a text note, not a list.`);
      const ids = new Set<string>();
      for (const r of which.items ?? []) ids.add(this.#asRead(view, () => resolveItem(r, view, { exact: true })).id);
      if (which.checked) for (const i of view.items) if (i.checked) ids.add(i.id);
      if (!ids.size) throw new UserError('not_found', which.checked ? `"${view.title || 'The list'}" has no checked items.` : 'Name the items to remove, or use checked: true to remove the checked ones.');
      const removed = view.items.filter((i) => ids.has(i.id)).map((i) => i.text);
      const removing = this.#tally('items', ids.size);
      this.#confirm(opts.confirmed, [removing.ask], { note: candidate(view), remove: removed }, [...ids]);
      const list = new Checklist(this.#items(view.id));
      list.remove(list.items.filter((i) => ids.has(i.id)));
      return {
        summary: `Removed ${ids.size} item${ids.size === 1 ? '' : 's'} from "${view.title || '(untitled)'}"`,
        nodes: list.changes(),
        created: [],
        notes: [view.id],
        counts: [removing],
        details: { removed },
      };
    });
  }

  labels(): { id: string; name: string; notes: number }[] {
    const counts = new Map<string, number>();
    for (const v of this.visible()) if (!v.trashed) for (const id of v.labelIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    return this.#shownLabels().map((l) => ({ id: l.mainId, name: l.name, notes: counts.get(l.mainId) ?? 0 })).sort((a, b) => a.name.localeCompare(b.name));
  }

  async manageLabels(input: { create?: string[]; rename?: { from: string; to: string }[] }): Promise<MutationResult> {
    return this.#mutate('keep_manage_labels', () => {
      const current = [...this.engine.state.labels.values()].map((l) => structuredClone(l));
      const created: string[] = [];
      const renamed: string[] = [];
      for (const r of input.rename ?? []) {
        const label = this.#labelNamed(r.from, current);
        const to = r.to.trim();
        if (!label) throw new UserError('not_found', `No label named "${r.from}".`, { existingLabels: this.#shownLabels(current).map((l) => l.name) });
        if (this.policy.isPolicyLabel(label.name)) throw new UserError('protected', `"${label.name}" is used by SuperKeep's privacy settings and cannot be renamed here.`);
        // Taking the name of a privacy label would put every note of this one under that setting.
        if (this.policy.isPolicyLabel(to)) throw new UserError('protected', `"${to}" is used by SuperKeep's privacy settings: no other label can take that name here.`);
        this.#labelBlock(label, 'renamed');
        const twin = this.#labelNamed(to, current);
        if (twin && twin !== label) throw new UserError('invalid', `A label named "${twin.name}" already exists. Use keep_delete_label with merge_into to merge.`);
        if (!to || to.length > MAX_LABEL_LENGTH) throw new UserError('invalid', `Label names must be 1–${MAX_LABEL_LENGTH} characters.`);
        if (label.name === to) continue;
        renamed.push(`${label.name} → ${to}`);
        label.name = to;
        label.timestamps = { ...label.timestamps, updated: keepTime() };
      }
      for (const given of input.create ?? []) {
        const name = given.trim();
        if (this.#labelNamed(name, current)) continue;
        this.#validateLabelName(name, current);
        const label = newLabel(name);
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
      const label = this.#labelNamed(name);
      if (!label) throw new UserError('not_found', `No label named "${name}".`, { existingLabels: this.#shownLabels().map((l) => l.name) });
      if (this.policy.isPolicyLabel(label.name)) throw new UserError('protected', `"${label.name}" is used by SuperKeep's privacy settings and cannot be deleted here.`);
      const using = this.#labelBlock(label, opts.mergeInto ? 'merged' : 'deleted');
      const target = opts.mergeInto ? this.#labelNamed(opts.mergeInto) : undefined;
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
      const views = this.#writables(refs, { exact: true });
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
      if (!target.length) return { summary: `every note in the trash (${blocked.length}) is one SuperKeep may not change`, nodes: [], created: [], notes: [] };
      this.#confirm(
        opts.confirmed,
        [`This deletes ${target.length} note${target.length === 1 ? '' : 's'} in the trash forever. It cannot be undone, not even with keep_undo.${blocked.length ? ` ${blocked.length} protected one${blocked.length === 1 ? ' stays' : 's stay'}.` : ''}`],
        { notes: target.map(candidate), skippedProtected: blocked.length },
      );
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
      await this.#sync();
      const view = this.#writable(ref);
      const title = view.title || '(untitled)';
      notInTrash(view);
      const others = this.#seenByOthers([view], 'the image');
      this.#confirm(opts.confirmed, [others.reason], { note: candidate(view), ...(others.sharedWith ? { sharedWith: others.sharedWith } : {}) });
      const note = this.#raw(view.id);
      if (!note.serverId) throw new UserError('not_saved', 'Keep has not finished saving this note yet. Try again in a moment.');
      const blob = newImageBlob(note, { mimetype: image.mimetype, width: image.width, height: image.height, byteSize: image.bytes.length });

      // Removes the attachment when the image did not make it, so no broken image stays behind.
      const removeEmpty = async () => {
        try {
          await this.#pull();
          const left = this.engine.get(blob.id);
          if (!left) return;
          const { delta } = await this.engine.writeUnlocked([deleteForeverPatch(left)]);
          this.views.update(this.engine.state, delta);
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
      await this.#pull();
      const after = this.engine.get(blob.id);
      const warnings = after?.blob?.is_uploaded === false ? ['Keep has the image but has not finished processing it; it shows up in the note in a moment.'] : [];
      const summary = `Attached an image to "${title}"`;
      const journalId = await this.#record({ tool: 'keep_attach_image', summary, noteIds: [view.id], before: [], after: after ? [undoableCopy(after)] : [], created: [blob.id] }, warnings);
      this.#scheduleSave();
      return {
        journalId,
        summary,
        notes: this.#shown([view.id]),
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
      const view = this.#writable(ref, { exact: true });
      const title = view.title || '(untitled)';
      notInTrash(view);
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
        verify: () => this.#verifyPeople(view.id, toAdd, toRemove),
      };
    });
  }

  #verifyPeople(noteId: string, added: string[], removed: string[]): string[] {
    const now = new Set((this.views.get(noteId)?.collaborators ?? []).map((c) => c.email.toLowerCase()));
    return [
      ...added.filter((e) => !now.has(e)).map((e) => `Keep has not listed ${e} yet. Google may still be processing the invitation; check with keep_get in a moment.`),
      ...removed.filter((e) => now.has(e)).map((e) => `Keep still lists ${e}. Check with keep_get in a moment.`),
    ];
  }

  // ---------------------------------------------------------------- history

  async history(limit = 20) {
    const entries = (await this.#journal?.entries()) ?? [];
    return entries
      .slice(-limit)
      .reverse()
      .map((e) => ({
        id: e.id,
        at: e.at,
        tool: e.tool,
        summary: this.#summaryOf(e),
        notes: e.noteIds.filter((id) => this.#mayName(id)),
        undone: !!e.undone,
        undoOf: e.undoOf,
      }));
  }

  /**
   * Whether the model may be told about a note the journal knows. One that is
   * gone could have been hidden before it went, so with notes to hide it is
   * not named.
   */
  #mayName(noteId: string): boolean {
    const view = this.views.get(noteId);
    return view ? !this.policy.isHidden(view) : !this.policy.hidesNotes;
  }

  #summaryOf(entry: JournalEntry): string {
    const secret = entry.noteIds.find((id) => !this.#mayName(id));
    if (secret === undefined) return entry.summary;
    return this.views.get(secret) ? 'A change to a note that is hidden from the assistant' : 'A change to a note that is no longer in Keep';
  }

  /**
   * The changes the next `count` undos revert, newest first. Fixed ids, so
   * each one is undone once. `forever`: how many between them deleted notes
   * forever, which are passed over.
   */
  async undoTargets(count: number): Promise<{ ids: string[]; forever: number }> {
    if (!this.#journal) throw new UserError('unsupported', 'Undo needs the journal, which is off.');
    const standing = [...(await this.#journal.entries())].reverse().filter(isStanding);
    const targets = standing.filter((e) => !isForever(e)).slice(0, count);
    const until = targets.length < count ? standing.length : standing.indexOf(targets[count - 1]!);
    return { ids: targets.map((e) => e.id), forever: standing.slice(0, until).filter(isForever).length };
  }

  /**
   * Undo one journal entry (default: the latest that is not undone and is not
   * itself an undo). An undo is a change like any other and follows the same
   * rules: nothing goes back onto a note the model may not change now, content
   * put back into a note other people can read now asks first, nobody is
   * invited again without asking (nor at all while sharing is off), and only
   * what the entry itself did to labels is reverted.
   *
   * When all of it was changed again since, there is nothing to undo: an error
   * for an entry asked for by id. Going back one by one (the default, or
   * `inOrder`) it counts as done, or every later undo would stop at it.
   */
  async undo(id?: string, opts: { confirmed?: Confirmed; inOrder?: boolean } = {}): Promise<MutationResult> {
    const journal = this.#journal;
    if (!journal) throw new UserError('unsupported', 'Undo needs the journal, which is off.');
    // Read with the engine locked, so two undos at once never take the same entry.
    return this.#mutate('keep_undo', async () => {
      const entries = await journal.entries();
      const newest = [...entries].reverse().filter(isStanding);
      const entry = id ? entries.find((e) => e.id === id) : newest[0];
      if (!entry) throw new UserError('not_found', id ? `No journal entry ${id} (entries are kept ${this.policy.opts.journalDays} days).` : 'There is nothing to undo.');
      if (entry.undone) throw new UserError('invalid', `Entry ${entry.id} was already undone.`);
      try {
        return this.#planUndo(entry, entries, { confirmed: opts.confirmed, inOrder: opts.inOrder ?? !id });
      } catch (err) {
        // One that cannot be undone must not keep the user from the ones before it.
        const before = id ? undefined : newest.slice(1).find((e) => !isForever(e) && e.noteIds.every((n) => this.#mayName(n)));
        if (!before || !(err instanceof UserError) || (err.code !== 'protected' && err.code !== 'unsupported')) throw err;
        throw new UserError(err.code, `${err.message} If the user means the change before it (${before.summary}), call keep_undo with id "${before.id}".`, err.data);
      }
    });
  }

  #planUndo(entry: JournalEntry, entries: JournalEntry[], opts: { confirmed: Confirmed; inOrder: boolean }): Plan {
    if (isForever(entry)) throw new UserError('unsupported', 'Deleting notes forever cannot be undone.');
    const warnings: string[] = [];
    const idNow = currentIds(entries);
    const change = this.#leaveStuck(changeOf(entry, idNow), warnings);
    const { after, created } = change;
    // The rules of any other change: nothing goes back onto a note the model may not change now.
    const touched = new Set([...entry.noteIds, ...change.before.map(noteOf)]);
    for (const noteId of touched) {
      const view = this.views.get(noteId);
      const block = view && this.policy.writeBlock(view, (id) => this.#createdByServer.has(id));
      if (!view || !block) continue;
      if (this.policy.isHidden(view)) throw new UserError('protected', 'This change cannot be undone here: it touched a note that is hidden from the assistant now.');
      throw new UserError('protected', `Cannot undo: "${view.title || view.id}" ${block}`);
    }

    const nodes: RawNode[] = [];
    const fresh: RawNode[] = [];
    const recreated = new Map<string, string>();
    const returned = new Map<string, string>();
    // Notes that get a title, text or items back: whoever reads them now sees that.
    const content = new Set<string>();
    // Text written since the change, which going back would lose.
    const replaces: { note: string; now: string; back: string }[] = [];
    const restores: string[] = [];
    const takesOut: string[] = [];
    const requests: { email: string; type: 'WR' | 'RM' }[] = [];
    let trashing = 0;
    const labels = this.#undoLabels(entry, touched, warnings);
    const labelStays = (labelId: string) => (labels?.labels ?? [...this.engine.state.labels.values()]).some((l) => l.mainId === labelId && !isSet(l.timestamps?.deleted));
    const titleOf = (noteId: string) => this.views.get(noteId)?.title || '(untitled)';
    const remove = (n: RawNode) => patch(n, { timestamps: { ...n.timestamps, deleted: keepTime() } });

    const arrivals = new Set(change.moved.values());

    for (const noteId of touched) {
      const top = change.before.find((n) => n.id === noteId);
      const items = change.before.filter((n) => n.type === 'LIST_ITEM' && n.parentId === noteId);
      const note = this.engine.get(noteId);
      if (!note) {
        if (top || items.length) warnings.push(`Could not restore ${this.#mayName(noteId) ? named([top ?? items[0]!]) : 'a note'}: it no longer exists.`);
        continue;
      }
      const name = `"${titleOf(noteId)}"`;
      const now = this.#items(noteId);
      // Added by the change, and not there by that id: removed, moved or converted since. The ones it moved here: see undoList.
      const lostTrack = [...(after?.values() ?? [])].filter((n) => n.parentId === noteId && created.has(n.id) && !arrivals.has(n.id) && !this.engine.get(n.id));
      if (lostTrack.length) warnings.push(`Not in ${name} any more: ${named(lostTrack)} (removed, moved or converted since).`);

      if (top && (entry.shared || entry.tool === 'keep_share')) {
        // Only the people this change touched go back: whoever it added is
        // removed, whoever it removed is invited again. Never the owner or
        // this account, and never people added since by other means.
        const me = this.email.toLowerCase();
        const people = (n: RawNode) => new Set((n.roleInfo ?? []).filter((r) => r.role !== 'O').map((r) => r.email?.toLowerCase()).filter((e): e is string => !!e && e !== me));
        const [has, had] = [people(note), people(top)];
        const added = entry.shared?.added ?? [...has].filter((e) => !had.has(e));
        const removed = entry.shared?.removed ?? [...had].filter((e) => !has.has(e));
        requests.push(...added.filter((e) => has.has(e)).map((email) => ({ email, type: 'RM' as const })), ...removed.filter((e) => !has.has(e)).map((email) => ({ email, type: 'WR' as const })));
        if (requests.length) nodes.push(patch(note, { shareRequests: requests }));
        continue;
      }

      if (created.has(noteId)) {
        if (isSet(note.timestamps?.trashed)) continue;
        // The user may have gone on writing in a note this change made.
        const says = (n: RawNode | undefined, body: RawNode[]) => [n?.title ?? '', ...body.map((i) => i.text ?? '').sort()].join('\n');
        const made = [...(after?.values() ?? [])];
        if (after && says(after.get(noteId), made.filter((n) => n.parentId === noteId && n.type === 'LIST_ITEM')) !== says(note, now))
          replaces.push({ note: noteId, now: [note.title, ...now.map((i) => i.text ?? '')].filter(Boolean).join('\n'), back: 'moved to the trash' });
        trashing++;
        nodes.push(patch(note, { timestamps: { ...note.timestamps, trashed: keepTime() } }));
        continue;
      }

      const back = top && revertNode(top, after?.get(noteId), note, labelStays);
      // The change converted it, and it was converted again since: neither its kind nor what it says can go back.
      const kind = top?.type !== (after?.get(noteId) ?? note).type ? top?.type : undefined;
      const reconverted = kind !== undefined && !back!.changes.type;
      if (back) {
        for (const field of back.kept) warnings.push(`The ${field} of ${name} was changed again since, so it stays as it is.`);
        for (const o of back.overwrites) replaces.push({ note: noteId, ...o });
        if (back.changes.title !== undefined) {
          content.add(noteId);
          if (back.changes.title) restores.push(back.changes.title);
        }
        if (isSet(back.changes.timestamps?.trashed)) trashing++;
      }

      const body: RawNode[] = [];
      if (reconverted) warnings.push(`${name} was converted again since, so its content stays as it is.`);
      else if (kind) {
        // Back to the other kind, Keep drops the items or text the note has now.
        if (this.views.get(noteId)?.attachments.length)
          throw new UserError('unsupported', `${name} has attachments, which Keep may drop when it goes back to being a ${kind === 'LIST' ? 'checklist' : 'text note'}. Convert it in the Keep app instead.`);
        const made = [...(after?.values() ?? [])].filter((n) => n.type === 'LIST_ITEM' && n.parentId === noteId);
        const text = (list: RawNode[]) => list.map((i) => i.text ?? '');
        if (!after || text(made).sort().join('\n') !== text(now).sort().join('\n')) replaces.push({ note: noteId, now: text(now).join('\n'), back: `the ${kind === 'LIST' ? 'checklist' : 'text'} it was` });
        const again = items.map((i) => newItem(note, i.text ?? '', { sortValue: i.sortValue ?? '0', checked: i.checked }));
        items.forEach((i, k) => recreated.set(i.id, again[k]!.id));
        items.forEach((i, k) => (again[k]!.superListItemId = recreated.get(i.superListItemId ?? '') ?? null));
        fresh.push(...again);
        body.push(...now.map(remove), ...again);
        restores.push(...text(again));
        content.add(noteId);
      } else if (note.type === 'LIST') {
        const undone = undoList(note, now, change, itemsAround(noteId, now, entries, entry, idNow), (id) => this.engine.get(id));
        warnings.push(...undone.warnings);
        for (const o of undone.overwrites) replaces.push({ note: noteId, ...o });
        for (const [was, is] of undone.recreated) recreated.set(was, is);
        for (const [there, here] of undone.returned) returned.set(there, here);
        fresh.push(...undone.fresh);
        takesOut.push(...undone.removed.filter((i) => !arrivals.has(i.id)).map((i) => i.text ?? ''));
        body.push(...undone.list.changes(), ...undone.fresh);
        const rewritten = undone.list.changedIds((k) => k === 'text').map((id) => undone.list.get(id)).filter((i) => !!i);
        restores.push(...[...undone.fresh, ...rewritten].map((i) => i.text ?? ''));
        if (undone.fresh.length || rewritten.length) content.add(noteId);
      } else {
        // A text note has one body, and no place for the items of the list it was.
        const lost = items.filter((i) => !now.some((n) => n.id === i.id));
        if (lost.length) warnings.push(lost.some((i) => after?.has(i.id)) ? `Could not put back ${named(lost)} (replaced since).` : `Could not put back ${named(lost)}: ${name} is a text note now.`);
        for (const n of now) {
          const was = items.find((i) => i.id === n.id);
          const undone = was && revertNode(was, after?.get(n.id), n, labelStays);
          if (undone && Object.keys(undone.changes).length) {
            for (const o of undone.overwrites) replaces.push({ note: noteId, ...o });
            body.push(patch(n, undone.changes));
            restores.push(undone.changes.text ?? '');
            content.add(noteId);
          } else if (created.has(n.id)) {
            if ((after?.get(n.id)?.text ?? '') !== (n.text ?? '')) replaces.push({ note: noteId, now: n.text ?? '', back: '' });
            body.push(remove(n));
          }
        }
      }
      if (back && Object.keys(back.changes).length) nodes.push(patch(note, back.changes));
      nodes.push(...body);
      for (const n of this.engine.children(noteId)) if (n.type === 'BLOB' && created.has(n.id)) nodes.push(remove(n));
    }

    // Inviting someone again sends them the note as it is now, and an email.
    const invites = requests.filter((r) => r.type === 'WR').map((r) => r.email);
    const sharedTitle = titleOf(entry.noteIds[0] ?? '');
    if (invites.length && !this.policy.enabled('sharing'))
      throw new UserError(
        'unsupported',
        `Undoing this would invite ${invites.join(', ')} to "${sharedTitle}" again, and sharing notes is turned off in SuperKeep. The user can share the note again in Google Keep, or turn sharing on ("Allow sharing notes" in Claude Desktop, --enable sharing elsewhere).`,
      );

    const summary = this.#summaryOf(entry);
    const shown = this.#shown([...touched]);
    const others = this.#seenByOthers(
      shown.filter((v) => content.has(v.id)),
      'the earlier content put back',
    );
    const rewritten = [...new Set(replaces.map((r) => `"${titleOf(r.note)}"`))].join(', ');
    const counts = [this.#tally('trash', trashing), this.#tally('items', takesOut.length)];
    this.#confirm(
      opts.confirmed,
      [
        touched.size > this.policy.opts.confirm.notes && `This undoes a change to ${touched.size} notes.`,
        ...counts.map((c) => c.ask),
        replaces.length > 0 &&
          (after
            ? `${rewritten} was edited after this change: undoing it takes away what was written since.`
            : `An older version of SuperKeep recorded this change, without what ${rewritten} said after it: undoing it replaces what it says now.`),
        others.reason,
        invites.length > 0 && `This invites ${invites.join(', ')} to "${sharedTitle}" again. They get the note in their Keep, can edit it, and Google emails them about it.`,
        labels?.reason,
      ],
      {
        undo: summary,
        entry: entry.id,
        notes: shown.map(candidate),
        ...(restores.length ? { restores: restores.map((t) => clip(t, 500)) } : {}),
        ...(takesOut.length ? { remove: takesOut } : {}),
        ...(replaces.length ? { replaces: replaces.map((r) => ({ now: clip(r.now, 500), back: clip(r.back, 500) })) } : {}),
        ...(replaces.some((r) => shown.some((v) => v.id === r.note && this.isUntrusted(v))) ? { untrusted: true } : {}),
        ...(others.sharedWith ? { sharedWith: others.sharedWith } : {}),
        ...(invites.length ? { invite: invites } : {}),
        ...(labels?.changes.length ? { labels: labels.changes } : {}),
      },
      // All of the text, and every node it writes, but not the new ids: those differ each time.
      [replaces, restores, nodes.filter((n) => this.engine.get(n.id)).map((n) => n.id)],
    );
    const nothing = !nodes.length && !labels?.labels;
    if (nothing && warnings.length && !opts.inOrder) throw new UserError('conflict', `Nothing was undone. ${warnings.join(' ')}`);
    return {
      summary: !nothing ? `Undid: ${summary}` : warnings.length ? `Nothing left to undo of: ${summary}` : `Undid: ${summary} (it was already as before)`,
      nodes,
      labels: labels?.labels,
      created: fresh.map((n) => n.id),
      notes: entry.noteIds.filter((n) => this.engine.get(n)),
      verify: () => [...warnings, ...this.#verifyPeople(entry.noteIds[0] ?? '', invites, requests.filter((r) => r.type === 'RM').map((r) => r.email))],
      ...(requests.length ? { shared: { added: invites, removed: requests.filter((r) => r.type === 'RM').map((r) => r.email) } } : {}),
      moved: Object.fromEntries(returned),
      recreated: Object.fromEntries(recreated),
      counts,
      undoOf: entry.id,
    };
  }

  /** Leaves out of an undo the items whose old list cannot take them back: they stay in the one they were moved to. */
  #leaveStuck(change: Change, warnings: string[]): Change {
    const stuck = new Set<string>();
    for (const [from, to] of change.moved) {
      const was = change.before.find((n) => n.id === from);
      const home = was && this.engine.get(noteOf(was));
      if (home?.type === 'LIST' && !isSet(home.timestamps?.trashed)) continue;
      stuck.add(from).add(to);
      const why = !home ? 'is gone' : home.type === 'LIST' ? 'is in the trash' : 'is a text note now';
      if (was) warnings.push(`${this.#mayName(noteOf(was)) ? named([was]) : 'An item'} stays where it is: the list it came from ${why}.`);
    }
    if (!stuck.size) return change;
    return { ...change, before: change.before.filter((n) => !stuck.has(n.id)), created: new Set([...change.created].filter((id) => !stuck.has(id))) };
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

/** Deleting forever leaves nothing to put back. */
const isForever = (e: JournalEntry) => e.tool === 'keep_delete_permanently' || e.tool === 'keep_empty_trash';

/**
 * A change the default undo may take: not undone yet, and not an undo itself.
 * So undoing twice reverts two changes; it does not redo the first one.
 * Journals written before undo entries carried undoOf are told apart by tool.
 */
const isStanding = (e: JournalEntry) => !e.undone && !e.undoOf && e.tool !== 'keep_undo';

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

/** Keep empties the trash after 7 days: what is written into a note there is lost. */
function notInTrash(v: NoteView): void {
  if (v.trashed) throw new UserError('invalid', `"${v.title || '(untitled)'}" is in the trash. Restore it first (keep_update with trashed: false).`);
}

/** The text and checked state asked for an item. Keep's rule: a parent is checked only together with its nested items. */
function edit(list: Checklist, item: RawNode, op: ItemOp): void {
  if (op.text !== undefined) item.text = lines(op.text);
  const parent = list.parent(item);
  if (op.checked) for (const i of parent ? [item] : list.family(item.id)) i.checked = true;
  else if (op.checked === false) {
    item.checked = false;
    if (parent) list.get(parent)!.checked = false;
  }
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
  if (input.labels) {
    const { set, add, remove } = input.labels;
    const what = [set && `exactly ${set.join(', ') || 'none'}`, add?.length && `add ${add.join(', ')}`, remove?.length && `remove ${remove.join(', ')}`].filter(Boolean);
    parts.push(what.length ? `labels (${what.join('; ')})` : 'labels');
  }
  return parts.join(', ') || 'nothing';
}

/** The note a node belongs to: itself, or the note it is an item or attachment of. */
const noteOf = (n: RawNode) => (n.parentId && n.parentId !== 'root' ? n.parentId : n.id);

/** Text as Keep stores it: Windows line ends would come back as a difference. */
const lines = (text: string) => text.replace(/\r\n?/g, '\n');

/** Nodes by what they say, for a message. */
function named(nodes: RawNode[]): string {
  const name = (n: RawNode) => `"${clip(n.title || n.text || (n.type === 'BLOB' ? 'an attachment' : '(untitled)'), 60)}"`;
  return `${nodes.slice(0, 5).map(name).join(', ')}${nodes.length > 5 ? ` and ${nodes.length - 5} more` : ''}`;
}

/** Keep kept another title or text than the one written: how it differs, without repeating a whole note. */
function differs(what: string, got: string, wanted: string): string {
  if (wanted.startsWith(got)) return `Keep kept only the first ${got.length} of the ${wanted.length} characters of ${what}.`;
  return `Keep kept ${what} as "${clip(got, 80)}" instead of "${clip(wanted, 80)}".`;
}

/** New items for a list, still without a place. `indent` nests one under the top-level item above it: `above` for the first ones. */
function buildItems(parent: RawNode, items: NewItemInput[], above: string | undefined, warnings: string[]): RawNode[] {
  const out: RawNode[] = [];
  let lastTop = above;
  for (const input of items) {
    if (input.indent && !lastTop) throw new UserError('invalid', `"${input.text}" cannot be indented: there is no item above it.`);
    const node = newItem(parent, lines(input.text), { sortValue: '0', checked: input.checked, superListItemId: input.indent ? lastTop! : null });
    out.push(node);
    if (!input.indent) lastTop = node.id;
  }
  warnings.push(...checkRule(out));
  return out;
}

/** New items that go together: a top-level one with the ones nested under it. */
interface NewGroup {
  top?: NewItemInput;
  /** The item already in the list that they nest under. */
  under?: string;
  nested: NewItemInput[];
}

/**
 * Sorts new items into groups and leaves out the ones the list has already:
 * an open one is skipped, a checked one is unchecked again. Items nested under
 * one that was left out still go under it.
 */
function groupNewItems(items: NewItemInput[], list: Checklist, dedupe: boolean): { groups: NewGroup[]; reopened: string[]; skipped: string[] } {
  const key = (text: string) => fold(text).trim();
  const existing = new Map<string, RawNode>();
  // Of two equal items the open one counts.
  if (dedupe) for (const i of list.items) if (!existing.has(key(i.text ?? '')) || !i.checked) existing.set(key(i.text ?? ''), i);
  const groups: NewGroup[] = [];
  const reopened: string[] = [];
  const skipped: string[] = [];
  let group: NewGroup | undefined;
  const start = (g: NewGroup) => {
    groups.push(g);
    return g;
  };
  for (const input of items) {
    const match = existing.get(key(input.text));
    if (match) {
      if (match.checked && !input.checked) {
        match.checked = false;
        // Keep unchecks the parent of an unchecked item.
        const parent = list.parent(match);
        if (parent) list.get(parent)!.checked = false;
        reopened.push(input.text);
      } else skipped.push(input.text);
      const under = list.parent(match) ?? match.id;
      if (!input.indent) group = groups.find((g) => g.under === under) ?? start({ under, nested: [] });
      continue;
    }
    if (input.indent) {
      group ??= start({ nested: [] });
      if (dedupe && group.nested.some((i) => key(i.text) === key(input.text))) skipped.push(input.text);
      else group.nested.push(input);
      continue;
    }
    const twin = dedupe ? groups.find((g) => g.top && key(g.top.text) === key(input.text)) : undefined;
    if (twin) skipped.push(input.text);
    group = twin ?? start({ top: input, nested: [] });
  }
  return { groups, reopened, skipped };
}