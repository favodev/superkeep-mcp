// write: keep_create, keep_update. lists: keep_add_items, keep_update_items, keep_remove_items.
import { z } from 'zod';
import type { ItemPlacementInput } from '../../services/keep.ts';
import { colorEnum, confirmToken, defineTool, itemInput, mutationOut, noteRef, position, runChange, toItem, type ToolHost } from './common.ts';

const textChange = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('append'), value: z.string().describe('Added as a new line at the end') }),
  z.strictObject({ mode: z.literal('prepend'), value: z.string().describe('Added as a new line at the start') }),
  z.strictObject({
    mode: z.literal('edit'),
    find: z.string().min(1).describe('Exact text currently in the note'),
    replace: z.string(),
    all: z.boolean().optional().describe('Replace every occurrence'),
  }),
  z.strictObject({ mode: z.literal('replace'), value: z.string().describe('The whole new text. Needs keep_get first') }),
], { error: 'text is {"mode": "append" | "prepend" | "replace", "value": string} or {"mode": "edit", "find": string, "replace": string}' });

const labelsChange = z
  .strictObject({
    add: z.array(z.string()).optional(),
    remove: z.array(z.string()).optional(),
    set: z.array(z.string()).optional().describe('Exactly these labels'),
  })
  .describe('Label names');

export function registerWriteTools(host: ToolHost): void {
  const { svc } = host;
  const limits = host.policy.opts;

  defineTool(
    host,
    'keep_create',
    'write',
    {
      title: 'Create a note',
      description:
        'Create a text note or a checklist. For a checklist give items (strings, or {text, checked, indent}); indent: true nests an item under the one above, one level deep as in Keep. Labels go by name; unknown names fail unless create_missing_labels is true. Pass an idempotency_key (any unique string) so a retry never creates a duplicate.',
      input: z.object({
        kind: z.enum(['note', 'list']).optional().describe('Default: "list" when items are given, else "note"'),
        title: z.string().optional(),
        text: z.string().optional().describe('Body of a text note. With kind "list" and no items, one item per line'),
        items: z.array(itemInput).max(500).optional().describe('Checklist items, in order'),
        labels: z.array(z.string()).optional(),
        create_missing_labels: z.boolean().optional(),
        color: colorEnum.optional(),
        pinned: z.boolean().optional(),
        archived: z.boolean().optional(),
        idempotency_key: z.string().max(200).optional(),
      }),
      output: mutationOut,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args, ctx) =>
      runChange(host, ctx, 'keep_create', args, () =>
        svc.create({
          kind: args.kind ?? (args.items?.length ? 'list' : 'note'),
          title: args.title,
          text: args.text,
          items: args.items?.map(toItem),
          labels: args.labels,
          createMissingLabels: args.create_missing_labels,
          color: args.color,
          pinned: args.pinned,
          archived: args.archived,
          idempotencyKey: args.idempotency_key,
        }),
      ),
  );

  defineTool(
    host,
    'keep_update',
    'write',
    {
      title: 'Change notes',
      description:
        `Change one note, or apply the same change to several (up to ${limits.maxBatch}; more than ${limits.confirm.notes} asks the user first). Text: "append"/"prepend" add a line; "edit" swaps an exact snippet like find-and-replace (fails if the snippet is missing, or appears more than once unless all: true); "replace" rewrites everything and needs keep_get first. Also title, color, pinned, archived, trashed (true moves to the trash, by id or exact title; false restores) and labels {add, remove, set}. kind converts: "list" turns each line into a checklist item ("- [x] milk" lines start checked), "note" joins the items as lines (checked state is lost). On shared notes color, pin, archive and labels are personal: collaborators do not see them, while a new title or text reaches them, so that asks the user first. For checklist items use keep_add_items or keep_update_items. keep_undo reverts.`,
      input: z.object({
        notes: z.array(noteRef).min(1).max(limits.maxBatch),
        kind: z.enum(['note', 'list']).optional().describe('Convert between text note and checklist'),
        title: z.string().optional(),
        text: textChange.optional(),
        color: colorEnum.optional(),
        pinned: z.boolean().optional(),
        archived: z.boolean().optional(),
        trashed: z.boolean().optional(),
        labels: labelsChange.optional(),
        create_missing_labels: z.boolean().optional(),
        confirm_token: confirmToken,
      }),
      output: mutationOut,
      // It can replace a text and move notes to the trash; keep_undo reverts both.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async (args, ctx) =>
      runChange(host, ctx, 'keep_update', args, (confirmed) =>
        svc.update(
          args.notes,
          {
            kind: args.kind,
            title: args.title,
            text: args.text,
            color: args.color,
            pinned: args.pinned,
            archived: args.archived,
            trashed: args.trashed,
            labels: args.labels,
            createMissingLabels: args.create_missing_labels,
          },
          { confirmed },
        ),
      ),
  );

  defineTool(
    host,
    'keep_add_items',
    'lists',
    {
      title: 'Add checklist items',
      description:
        'Add items to a checklist. By default an item already open in the list is skipped and a matching checked one is unchecked again (dedupe: false always adds). position: "bottom" (default), "top", {"after": item} (after that item and its nested items; next to a nested item, nested there too) or {"before": item}. indent: true nests under the item above, one level deep; to nest under an item already in the list, name it first: ["Dairy", {"text": "milk", "indent": true}]. Asks the user first when other people can read the list.',
      input: z.object({
        note: noteRef,
        items: z.array(itemInput).min(1).max(200),
        position: position.optional(),
        dedupe: z.boolean().optional().describe('Default true'),
        confirm_token: confirmToken,
      }),
      output: mutationOut,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args, ctx) =>
      runChange(host, ctx, 'keep_add_items', args, (confirmed) =>
        svc.addItems(args.note, args.items.map(toItem), { placement: args.position as ItemPlacementInput | undefined, dedupe: args.dedupe, confirmed }),
      ),
  );

  defineTool(
    host,
    'keep_update_items',
    'lists',
    {
      title: 'Change checklist items',
      description:
        'Check, uncheck, rename, indent, unindent or move items of a checklist, referenced by id or text. Changes apply in order, each on the result of the one before. An item moved next to a nested one nests there; moved anywhere else it is a top-level item. to_list moves an item and its nested items to another checklist (move then places it there). Keep rules: checking an item checks its nested items too; unchecking a nested item unchecks its parent; nesting is one level and the first item cannot be indented. check_all / uncheck_all act on every item. Asks the user first for more than 25 checks at once, and for new text or moved items that other people would read.',
      input: z.object({
        note: noteRef,
        changes: z
          .array(
            z.strictObject({
              item: z.string().min(1).describe('Item id or text'),
              text: z.string().optional().describe('New text'),
              checked: z.boolean().optional(),
              indent: z.enum(['indent', 'unindent']).optional(),
              move: position.optional(),
              to_list: noteRef.optional().describe('Another checklist to move the item to'),
            }),
          )
          .max(200)
          .optional(),
        check_all: z.boolean().optional(),
        uncheck_all: z.boolean().optional(),
        confirm_token: confirmToken,
      }),
      output: mutationOut,
      // It can replace the text of an item; keep_undo reverts it.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (args, ctx) =>
      runChange(host, ctx, 'keep_update_items', args, (confirmed) =>
        svc.updateItems(
          args.note,
          (args.changes ?? []).map(({ to_list, ...c }) => ({ ...c, move: c.move as ItemPlacementInput | undefined, toList: to_list })),
          { checkAll: args.check_all, uncheckAll: args.uncheck_all },
          { confirmed },
        ),
      ),
  );

  defineTool(
    host,
    'keep_remove_items',
    'lists',
    {
      title: 'Remove checklist items',
      description:
        `Delete items from a checklist, by id or exact text, or every checked item with checked: true. Items nested under a removed item move up one level. More than ${limits.confirm.itemsRemoved} items asks the user first. keep_undo puts them back.`,
      input: z.object({
        note: noteRef,
        items: z.array(z.string().min(1)).max(200).optional().describe('Item ids or texts'),
        checked: z.boolean().optional().describe('true: remove every checked item'),
        confirm_token: confirmToken,
      }),
      output: mutationOut,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (args, ctx) => runChange(host, ctx, 'keep_remove_items', args, (confirmed) => svc.removeItems(args.note, { items: args.items, checked: args.checked }, { confirmed })),
  );
}
