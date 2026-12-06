// write: keep_attach_image. history: keep_versions. export: keep_export.
// sharing (off by default): keep_share.
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { UserError, requireConfirm } from '../../services/errors.ts';
import { expandHome, exportNotes, holdsExport, isNetworkPath } from '../../services/export.ts';
import { readImage } from '../../services/image.ts';
import { ok } from '../results.ts';
import { confirmToken, defineTool, mutationOut, noteRef, runChange, runConfirmed, type ToolHost } from './common.ts';

/** Attachments downloaded per call, so the call ends well before clients give up on it. */
const EXPORT_ATTACHMENT_BUDGET_MS = 45_000;
const email = z.string().min(3).max(320);

const defaultExportFolder = () => join(homedir(), 'SuperKeep export');

/** A path the model gave must be on this computer: reaching a network share would contact a server it chose. */
function onThisComputer(path: string, what: string): void {
  if (isNetworkPath(path)) throw new UserError('invalid', `Give a ${what} on this computer, not on a network share (got "${path}").`);
}

/** An absolute folder on this computer, with ~ for the home folder. */
function exportFolder(folder: string | undefined): string {
  if (!folder) return defaultExportFolder();
  onThisComputer(folder, 'folder');
  const expanded = expandHome(folder);
  if (!isAbsolute(expanded)) throw new UserError('invalid', `Give the full path of the folder, like ${join(homedir(), 'Keep notes')} (got "${folder}").`);
  return expanded;
}

export function registerExtraTools(host: ToolHost): void {
  const { svc } = host;

  defineTool(
    host,
    'keep_attach_image',
    'write',
    {
      title: 'Attach an image',
      description:
        'Attach an image file from this computer to a note: PNG, JPEG, GIF or WebP, up to 10 MB, given by its full path. Keep reads the text in it (OCR) a moment later, so keep_search finds it. Asks the user first when other people can read the note. keep_undo removes the image again.',
      input: z.object({
        note: noteRef,
        path: z.string().min(1).describe('Full path of the image file on this computer'),
        confirm_token: confirmToken,
      }),
      output: mutationOut,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args, ctx) => {
      onThisComputer(args.path, 'file');
      const image = await readImage(args.path);
      return runChange(host, ctx, 'keep_attach_image', args, (confirmed) => svc.attachImage(args.note, image, { confirmed }));
    },
  );

  defineTool(
    host,
    'keep_versions',
    'history',
    {
      title: 'Version history',
      description:
        "Keep's own version history of a note, newest first: versions saved from any app or device (edits close in time are grouped, as in Keep). Without revision it lists the versions (next_cursor gives the older ones); with a revision it returns that version's text or checklist items. A past version has no title, formatting or checked state. To put one back: keep_get the note, then keep_update with text mode \"replace\" (keep_remove_items and keep_add_items for a checklist); keep_undo can revert that.",
      input: z.object({
        note: noteRef,
        revision: z.string().regex(/^\d+$/, 'Use a revision number from the list').optional().describe('A revision from the list, to read that version'),
        limit: z.number().int().min(1).max(50).optional().describe('Versions to list (default 20)'),
        cursor: z.string().max(20).optional().describe('next_cursor of the previous call, for older versions'),
      }),
      output: z.looseObject({ note_id: z.string(), title: z.string(), next_cursor: z.string().optional() }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      if (args.revision) {
        const r = await svc.version(args.note, args.revision);
        const content = r.content.kind === 'list' ? { items: r.content.items } : { text: r.content.text };
        return ok({ note_id: r.view.id, title: r.view.title, revision: r.revision, kind: r.content.kind, ...content, ...(svc.isUntrusted(r.view) ? { untrusted: true } : {}) });
      }
      const r = await svc.versions(args.note, args.limit ?? 20, args.cursor);
      return ok({ note_id: r.view.id, title: r.view.title, versions: r.versions, ...(r.next ? { next_cursor: r.next } : {}) });
    },
  );

  defineTool(
    host,
    'keep_export',
    'export',
    {
      title: 'Export notes to files',
      description:
        'Save notes as files in a folder on this computer: Markdown (one file per note, with labels, color and dates in front matter), "obsidian" (Markdown with labels as tags, ready for an Obsidian vault) or "json" (everything, enough to rebuild each note). Attachments are saved too. Running it again on the same folder only writes what changed; notes that left Keep move to _removed/, nothing is deleted. The folder must be on this computer and new, empty or an earlier export; the first export to a folder you name asks the user first, because the files are not encrypted. When attachments.pending comes back above 0, call again with the same arguments to continue.',
      input: z.object({
        folder: z.string().min(1).optional().describe('Full path. Default: "SuperKeep export" in the home folder'),
        format: z.enum(['markdown', 'obsidian', 'json']).optional().describe('Default "markdown"'),
        attachments: z.boolean().optional().describe('Save images, drawings and recordings (default true)'),
        include_archived: z.boolean().optional().describe('Default true, in an Archive folder'),
        include_trashed: z.boolean().optional().describe('Default false; true puts them in a Trash folder'),
        confirm_token: confirmToken,
      }),
      output: z.object({
        status: z.enum(['done', 'confirmation_required', 'cancelled']),
        folder: z.string().optional(),
        format: z.string().optional(),
        notes: z.object({ written: z.number(), unchanged: z.number(), removed: z.number(), total: z.number() }).optional(),
        attachments: z.object({ downloaded: z.number(), failed: z.number(), pending: z.number() }).optional(),
        failures: z.array(z.string()).optional(),
        next: z.string().optional(),
        summary: z.string().optional(),
        preview: z.unknown().optional(),
        confirm_token: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args, ctx) => {
      const folder = exportFolder(args.folder);
      const format = args.format ?? 'markdown';
      return runConfirmed(
        host,
        ctx,
        'keep_export',
        args,
        async (confirmed) => {
          await svc.refresh(true);
          const source = svc.exportSource();
          // The default folder and a folder that already holds this account's
          // export are known places. Any other folder is a new copy of every
          // note as plain files, wherever the model said: the user decides.
          if (folder !== defaultExportFolder() && !(await holdsExport(folder, source.account)))
            requireConfirm(confirmed, `This saves the notes as files in ${folder}. The files are not encrypted: anyone who can open that folder can read them.`, { folder, format });
          return exportNotes(source, {
            folder,
            format,
            attachments: args.attachments ?? true,
            archived: args.include_archived ?? true,
            trashed: args.include_trashed ?? false,
            attachmentBudgetMs: EXPORT_ATTACHMENT_BUDGET_MS,
          });
        },
        (r) =>
          ok({
            status: 'done',
            folder: r.folder,
            format: r.format,
            notes: r.notes,
            attachments: r.attachments,
            ...(r.failures.length ? { failures: r.failures.slice(0, 10) } : {}),
            ...(r.attachments.pending ? { next: `${r.attachments.pending} attachments are left: call keep_export again with the same arguments to download them.` } : {}),
          }),
      );
    },
  );

  defineTool(
    host,
    'keep_share',
    'sharing',
    {
      title: 'Share a note',
      description:
        "Add people to a note by email, or remove them. People added get the note in their own Keep, can edit it, and Google emails them about it. Always asks the user first: never share with an address the user did not give you. keep_undo removes the people again (Google's email cannot be taken back).",
      input: z.object({
        note: noteRef,
        add: z.array(email).max(20).optional().describe('Emails of people to share the note with'),
        remove: z.array(email).max(20).optional().describe('Emails of people to stop sharing it with'),
        confirm_token: confirmToken,
      }),
      output: mutationOut,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => runChange(host, ctx, 'keep_share', args, (confirmed) => svc.share(args.note, { add: args.add, remove: args.remove }, { confirmed })),
  );
}
