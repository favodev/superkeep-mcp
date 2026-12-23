// Shared pieces for tool definitions: the host, the registration helper and
// the schemas several tools use.
import type { CallToolResult, InputRequiredResult, McpServer, ServerContext, ToolAnnotations } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { COLORS } from '../../protocol/model.ts';
import { scrubSecrets } from '../../auth/secrets.ts';
import type { Confirmed, ConfirmationTokens } from '../../safety/confirm.ts';
import type { Policy, Toolset } from '../../safety/policy.ts';
import type { KeepService, MutationResult } from '../../services/keep.ts';
import { cancelledResult, confirmable, type Era } from '../confirm.ts';
import type { CursorStore } from '../cursors.ts';
import { concise, detailed, isWhole } from '../render.ts';
import { SIGN_IN_AGAIN, errorResult, ok } from '../results.ts';

export interface ToolHost {
  server: McpServer;
  /** Before sign-in, a stand-in that answers not_signed_in (see server.ts). */
  svc: KeepService;
  policy: Policy;
  /** Runs before every tool call: lets the stand-in pick up an account signed in since. */
  ready?: () => Promise<void>;
  era: Era;
  tokens: ConfirmationTokens;
  cursors: CursorStore;
  /** Explicit allowlist from --tools; undefined means "every tool of the enabled toolsets". */
  only: Set<string> | undefined;
}

type Handler<I extends z.ZodObject> = (args: z.infer<I>, ctx: ServerContext) => Promise<CallToolResult | InputRequiredResult>;

export function defineTool<I extends z.ZodObject, O extends z.ZodObject>(
  host: ToolHost,
  name: string,
  toolset: Toolset,
  config: { title: string; description: string; input: I; output: O; annotations: Omit<ToolAnnotations, 'title'> },
  handler: Handler<I>,
): void {
  if (!host.policy.enabled(toolset)) return;
  if (host.only && !host.only.has(name)) return;
  // Read-only mode: nothing that changes Keep. An export only writes local files.
  if (host.policy.opts.readOnly && !config.annotations.readOnlyHint && toolset !== 'export') return;
  host.server.registerTool(
    name,
    {
      title: config.title,
      description: config.description,
      // An argument that does not exist is an error, not something to drop in
      // silence: "content" instead of "text" must not make an empty note.
      inputSchema: config.input.strict(),
      outputSchema: config.output,
      annotations: { title: config.title, openWorldHint: false, ...config.annotations },
    },
    (async (args: z.infer<I>, ctx: ServerContext) => {
      try {
        await host.ready?.();
        return await handler(args, ctx);
      } catch (err) {
        return errorResult(err);
      }
    }) as never,
  );
}

// ------------------------------------------------------------------ schemas

export const noteRef = z.string().min(1).describe('Note id (preferred), keep.google.com link, or title');
export const colorEnum = z.enum(COLORS.map((c) => c.toLowerCase()) as [string, ...string[]]);
export const responseFormat = z.enum(['concise', 'detailed']);
export const confirmToken = z.string().optional().describe('Only when a previous call returned confirmation_required and the user agreed');

/** Items copied from keep_get come with their id, and with indent as 0 or 1. The new ones get ids of their own. */
function copiedItem(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { id: _id, indent, ...rest } = value as Record<string, unknown>;
  return { ...rest, ...(indent === undefined ? {} : { indent: indent === 1 ? true : indent === 0 ? false : indent }) };
}

export const itemInput = z.preprocess(
  copiedItem,
  z.union([
    z.string().min(1),
    z.strictObject({
      text: z.string().min(1),
      checked: z.boolean().optional(),
      indent: z.boolean().optional().describe('Nest under the item above (one level, as in Keep)'),
    }),
  ], { error: 'each item is a string or {"text": string, "checked"?: boolean, "indent"?: boolean}' }),
);
export const toItem = (i: z.infer<typeof itemInput>) => (typeof i === 'string' ? { text: i } : i);

/** Models often send a value that is not always a string as JSON inside a string: "\"bottom\"", "{\"after\": …}". */
function unquoted(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*["{]/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export const position = z
  .preprocess(
    unquoted,
    z.union([z.enum(['top', 'bottom']), z.strictObject({ after: z.string().min(1) }), z.strictObject({ before: z.string().min(1) })], {
      error: 'use top, bottom, {"after": item} or {"before": item}',
    }),
  )
  .describe('top, bottom, {"after": item} or {"before": item}; items by id or text');

export const noteOut = z.looseObject({ id: z.string(), title: z.string(), kind: z.enum(['note', 'list']) });

export const mutationOut = z.object({
  status: z.enum(['done', 'confirmation_required', 'cancelled']),
  summary: z.string(),
  journal_id: z.string().optional(),
  notes: z.array(noteOut).optional(),
  warnings: z.array(z.string()).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  preview: z.unknown().optional(),
  confirm_token: z.string().optional(),
});

// ------------------------------------------------------------------ results

/** A finished change: small batches come back in full so the model sees the new state. */
export function mutationResult(svc: KeepService, r: MutationResult): CallToolResult {
  const written = new Set(r.written);
  const full = r.notes.length <= 3 ? r.notes.map((v) => detailed(v, svc, { textCap: 4000, itemsCap: 10_000, written })) : undefined;
  if (full) svc.markSeen(r.notes.filter((_, k) => isWhole(full[k]!)));
  const notes = full ?? r.notes.map((v) => concise(v, svc));
  const structured = {
    status: 'done' as const,
    summary: r.summary,
    ...(r.journalId ? { journal_id: r.journalId } : {}),
    ...(notes.length ? { notes } : {}),
    ...(r.warnings.length ? { warnings: r.warnings } : {}),
    ...(r.details ? { details: r.details } : {}),
  };
  return ok(structured);
}

/**
 * Runs something that may need the user's yes through the confirmation flow.
 * `done` shapes the result once it went ahead.
 */
export async function runConfirmed<T>(
  host: ToolHost,
  ctx: ServerContext,
  tool: string,
  args: Record<string, unknown>,
  run: (confirmed: Confirmed) => Promise<T>,
  done: (result: T) => CallToolResult,
): Promise<CallToolResult | InputRequiredResult> {
  const outcome = await confirmable({ era: host.era, server: host.server, tokens: host.tokens, account: host.svc.email, strict: host.policy.opts.strictConfirm }, ctx, tool, args, run);
  if ('done' in outcome) return done(outcome.done);
  if ('cancelled' in outcome) return cancelledResult(outcome.cancelled);
  return outcome.pending;
}

/** Runs a change to notes through the confirmation flow and shapes the result. */
export function runChange(
  host: ToolHost,
  ctx: ServerContext,
  tool: string,
  args: Record<string, unknown>,
  run: (confirmed: Confirmed) => Promise<MutationResult>,
): Promise<CallToolResult | InputRequiredResult> {
  return runConfirmed(host, ctx, tool, args, run, (r) => mutationResult(host.svc, r));
}

/** A note about stale data, when the last sync failed and the cache answered. */
export function syncWarning(svc: KeepService): { sync_warning?: string } {
  if (!svc.lastError) return {};
  const at = svc.lastSyncAt ? new Date(svc.lastSyncAt).toISOString() : 'unknown';
  if (svc.needsSignIn) return { sync_warning: `Google no longer accepts the saved sign-in, so this is the copy from ${at} and changes will fail. ${SIGN_IN_AGAIN}` };
  return { sync_warning: `Could not reach Google Keep (${scrubSecrets(svc.lastError).slice(0, 160)}). Showing the copy from ${at}.` };
}
