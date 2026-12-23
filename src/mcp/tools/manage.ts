// labels: keep_manage_labels, keep_delete_label. history: keep_history, keep_undo.
// danger (off by default): keep_delete_permanently, keep_empty_trash.
import { z } from 'zod';
import { UserError } from '../../services/errors.ts';
import type { MutationResult } from '../../services/keep.ts';
import { errorText, ok } from '../results.ts';
import { confirmToken, defineTool, mutationOut, mutationResult, noteRef, runChange, type ToolHost } from './common.ts';

export function registerManageTools(host: ToolHost): void {
  const { svc } = host;

  defineTool(
    host,
    'keep_manage_labels',
    'labels',
    {
      title: 'Create or rename labels',
      description:
        'Create labels and rename them (Keep allows 50 labels of up to 50 characters). Returns every label with its number of notes, so calling it with no arguments just lists them. To put labels on notes use keep_update; to delete or merge labels use keep_delete_label.',
      input: z.object({
        create: z.array(z.string().min(1)).max(50).optional(),
        rename: z.array(z.strictObject({ from: z.string().min(1), to: z.string().min(1) })).max(50).optional(),
      }),
      output: z.object({ status: z.string(), summary: z.string(), journal_id: z.string().optional(), labels: z.array(z.object({ name: z.string(), notes: z.number() })) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      let summary = 'Current labels';
      let journalId: string | undefined;
      if (args.create?.length || args.rename?.length) {
        const r = await svc.manageLabels({ create: args.create, rename: args.rename });
        summary = r.summary;
        journalId = r.journalId;
      } else await svc.refresh();
      return ok({ status: 'done', summary, ...(journalId ? { journal_id: journalId } : {}), labels: svc.labels().map((l) => ({ name: l.name, notes: l.notes })) });
    },
  );

  defineTool(
    host,
    'keep_delete_label',
    'labels',
    {
      title: 'Delete or merge a label',
      description:
        'Delete a label. Notes keep their content and only lose the label. With merge_into, its notes get that other label first, which merges the two. Asks the user first when notes use the label. keep_undo restores it.',
      input: z.object({ name: z.string().min(1), merge_into: z.string().min(1).optional(), confirm_token: confirmToken }),
      output: mutationOut,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (args, ctx) => runChange(host, ctx, 'keep_delete_label', args, (confirmed) => svc.deleteLabel(args.name, { mergeInto: args.merge_into, confirmed })),
  );

  defineTool(
    host,
    'keep_history',
    'history',
    {
      title: 'Change history',
      description: `Changes made through SuperKeep in the last ${host.policy.opts.journalDays} days, newest first, with the ids keep_undo takes. Changes made in the Keep apps are not listed.`,
      input: z.object({ limit: z.number().int().min(1).max(100).optional().describe('Default 20') }),
      output: z.object({
        entries: z.array(z.object({ id: z.string(), at: z.string(), tool: z.string(), summary: z.string(), notes: z.array(z.string()), undone: z.boolean(), undoOf: z.string().optional() })),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      await svc.refresh(); // which notes are hidden may have changed
      const entries = await svc.history(args.limit ?? 20);
      return ok({ entries: entries.map(({ undoOf, ...e }) => ({ ...e, ...(undoOf ? { undoOf } : {}) })) });
    },
  );

  defineTool(
    host,
    'keep_undo',
    'history',
    {
      title: 'Undo changes',
      description:
        'Revert changes from keep_history: the latest one not yet undone by default, a given id, or the last `count`. Puts back only what the change touched (anything else edited since stays), re-creates removed items, reverts what the change did to labels, and moves notes the change created to the trash. Notes deleted forever cannot come back. Asks the user first when the text was edited again since, when it puts content back into a note other people can read now, when it would invite someone again, and past the same limits as any other change.',
      input: z.object({
        id: z.string().optional(),
        count: z.number().int().min(1).max(10).optional().describe('Undo the last N changes (default 1)'),
        confirm_token: confirmToken,
      }),
      output: mutationOut,
      // It puts earlier content back over the current one, and moves notes a change created to the trash.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async (args, ctx) => {
      if (args.id && args.count && args.count > 1) throw new UserError('invalid', 'Give either id or count, not both.');
      if ((args.count ?? 1) === 1) return runChange(host, ctx, 'keep_undo', args, (confirmed) => svc.undo(args.id, { confirmed }));
      // Several: the entries are fixed first, so each is undone once. One that
      // needs the user's yes stops the run; it is undone on its own, by id.
      const { ids: targets, forever } = await svc.undoTargets(args.count!);
      if (!targets.length) throw new UserError('not_found', forever ? 'There is nothing to undo: notes deleted forever cannot come back.' : 'There is nothing to undo.');
      const results: MutationResult[] = [];
      const stopped: string[] = [];
      for (const [k, target] of targets.entries()) {
        try {
          results.push(await svc.undo(target, { confirmed: false, inOrder: true }));
        } catch (err) {
          const ask = err instanceof UserError && err.code === 'confirm_required';
          // With some undone already, an error alone would read as if nothing had been.
          if (!ask && !results.length) throw err;
          stopped.push(ask ? `Stopped before change ${target}: ${err.message} Undo it on its own with keep_undo id "${target}", which asks the user.` : `Stopped at change ${target}: ${errorText(err)}`);
          if (k + 1 < targets.length) stopped.push(`Not undone yet: ${targets.slice(k + 1).join(', ')}.`);
          break;
        }
      }
      if (!results.length) throw new UserError('confirm_required', stopped.join(' '));
      const merged: MutationResult = {
        journalId: results[results.length - 1]!.journalId,
        summary: results.map((r) => r.summary).join('; '),
        notes: [...new Map(results.flatMap((r) => r.notes).map((n) => [n.id, n])).values()],
        warnings: [
          ...results.flatMap((r) => r.warnings),
          ...(forever ? [`${forever} change${forever === 1 ? '' : 's'} among them deleted notes forever, which cannot be undone.`] : []),
          ...stopped,
        ],
        written: results.flatMap((r) => r.written ?? []),
      };
      return mutationResult(svc, merged);
    },
  );

  defineTool(
    host,
    'keep_delete_permanently',
    'danger',
    {
      title: 'Delete notes forever',
      description: 'Delete notes for good, skipping the trash. This cannot be undone, not even with keep_undo, and always asks the user first. To delete normally, use keep_update with trashed: true.',
      input: z.object({ notes: z.array(noteRef).min(1).max(host.policy.opts.maxBatch), confirm_token: confirmToken }),
      output: mutationOut,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (args, ctx) => runChange(host, ctx, 'keep_delete_permanently', args, (confirmed) => svc.deleteForever(args.notes, { confirmed })),
  );

  defineTool(
    host,
    'keep_empty_trash',
    'danger',
    {
      title: 'Empty the trash',
      description: 'Delete every note in the trash forever. Cannot be undone and always asks the user first. Keep also empties the trash by itself after 7 days.',
      input: z.object({ confirm_token: confirmToken }),
      output: mutationOut,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (args, ctx) => runChange(host, ctx, 'keep_empty_trash', args, (confirmed) => svc.emptyTrash({ confirmed })),
  );
}
