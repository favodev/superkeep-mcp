// What the model may see and change.
import type { NoteView } from '../protocol/model.ts';
import { fold } from '../store/search.ts';

export const TOOLSETS = ['core', 'write', 'lists', 'labels', 'history', 'export', 'sharing', 'danger'] as const;
export type Toolset = (typeof TOOLSETS)[number];
export const DEFAULT_TOOLSETS: Toolset[] = ['core', 'write', 'lists', 'labels', 'history', 'export'];
/** What read-only mode keeps: reading, and exporting to files (which never changes Keep). */
export const READ_ONLY_TOOLSETS: Toolset[] = ['core', 'history', 'export'];

export interface PolicyOptions {
  readOnly: boolean;
  toolsets: Toolset[];
  /** Writes only to notes with this label, plus notes this server created. */
  scopeLabel: string | undefined;
  /** Notes with these labels are readable but never modified. */
  protectLabels: string[];
  /** Notes with these labels never reach the model. */
  hideLabels: string[];
  /** Notes owned by someone else: mark them untrusted, or hide them. */
  foreignNotes: 'mark' | 'hide';
  /** Ask for confirmation above these counts. */
  confirm: { notes: number; itemsRemoved: number; itemsChecked: number };
  maxBatch: number;
  journalDays: number;
  /** Seconds a cached state stays fresh before a read syncs again. */
  freshSeconds: number;
}

export const defaultPolicy = (): PolicyOptions => ({
  readOnly: false,
  toolsets: [...DEFAULT_TOOLSETS],
  scopeLabel: undefined,
  protectLabels: [],
  hideLabels: [],
  foreignNotes: 'mark',
  confirm: { notes: 10, itemsRemoved: 10, itemsChecked: 25 },
  maxBatch: 50,
  journalDays: 30,
  freshSeconds: 30,
});

const hasLabel = (view: NoteView, names: string[]) => {
  if (!names.length) return false;
  const wanted = new Set(names.map(fold));
  return view.labels.some((l) => wanted.has(fold(l)));
};

export class Policy {
  readonly opts: PolicyOptions;

  constructor(opts: Partial<PolicyOptions> = {}) {
    this.opts = { ...defaultPolicy(), ...opts };
    if (this.opts.readOnly) this.opts.toolsets = this.opts.toolsets.filter((t) => READ_ONLY_TOOLSETS.includes(t));
  }

  /** A hidden note never reaches the model: not in search, get, resources or counts. */
  isHidden(view: NoteView): boolean {
    if (hasLabel(view, this.opts.hideLabels)) return true;
    return this.opts.foreignNotes === 'hide' && !view.ownedByMe;
  }

  /** Content written by someone else: shown, but flagged as untrusted data. */
  isUntrusted(view: NoteView, accountEmail: string): boolean {
    if (!view.ownedByMe) return true;
    const by = view.lastModifiedBy?.toLowerCase();
    return !!by && by !== accountEmail.toLowerCase();
  }

  /** Why this note cannot be modified, or undefined when it can. */
  writeBlock(view: NoteView, createdByServer: (id: string) => boolean): string | undefined {
    if (this.opts.readOnly) return 'SuperKeep is running in read-only mode.';
    if (this.isHidden(view)) return 'This note is hidden from the assistant.';
    if (hasLabel(view, this.opts.protectLabels)) return `This note is protected (label ${this.opts.protectLabels.map((l) => `"${l}"`).join(', ')}): it can be read but not changed.`;
    if (this.opts.scopeLabel && !hasLabel(view, [this.opts.scopeLabel]) && !createdByServer(view.id))
      return `SuperKeep may only change notes labelled "${this.opts.scopeLabel}" or created by it.`;
    return undefined;
  }

  /** Label names that must never be removed or renamed by the model (they enforce the policy). */
  isPolicyLabel(name: string): boolean {
    const n = fold(name);
    return [...this.opts.protectLabels, ...this.opts.hideLabels, ...(this.opts.scopeLabel ? [this.opts.scopeLabel] : [])].some((l) => fold(l) === n);
  }

  enabled(toolset: Toolset): boolean {
    return this.opts.toolsets.includes(toolset);
  }
}
