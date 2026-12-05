// Confirmation for risky changes, in the best way the client supports:
//
//   2026-07-28 era, client with elicitation → input_required with a form
//   2025 era, client with elicitation       → elicitation/create (push)
//   otherwise                               → preview + confirm_token
//
// The service decides WHEN confirmation is needed (UserError confirm_required);
// this file only decides HOW to ask. Tokens are random, single use, bound to
// the account and the exact arguments, so the model cannot reuse one for a
// different change. requestState carries only such a token, looked up on the
// server: a forged or replayed state is rejected.
import { CLIENT_CAPABILITIES_META_KEY, inputRequired, inputResponse, type CallToolResult, type InputRequiredResult, type McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { argsHash, type ConfirmationTokens } from '../safety/confirm.ts';
import { UserError } from '../services/errors.ts';
import type { MutationResult } from '../services/keep.ts';

export type Era = 'legacy' | 'modern';

export interface ConfirmDeps {
  era: Era;
  server: McpServer;
  tokens: ConfirmationTokens;
  account: string;
}

const KEY = 'confirm';
const confirmSchema = z.object({ confirm: z.boolean().describe('Check to go ahead with the change') });

type Outcome = { done: MutationResult } | { cancelled: string } | { pending: CallToolResult | InputRequiredResult };

function clientCanElicit(deps: ConfirmDeps, ctx: ServerContext): boolean {
  if (deps.era === 'modern') {
    const env = ctx.mcpReq.envelope as Record<string, { elicitation?: unknown } | undefined> | undefined;
    return !!env?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation;
  }
  // 2025 era: capabilities come from initialize.
  return !!deps.server.server.getClientCapabilities()?.elicitation;
}

function previewText(message: string, preview: unknown): string {
  return `${message}\n\n${JSON.stringify(preview, null, 1).slice(0, 2000)}`;
}

/**
 * Runs a change that may need confirmation. `run(false)` is tried first; when
 * the service answers confirm_required, the user is asked and `run(true)`
 * performs the change.
 */
export async function confirmable(
  deps: ConfirmDeps,
  ctx: ServerContext,
  tool: string,
  args: Record<string, unknown>,
  run: (confirmed: boolean) => Promise<MutationResult>,
): Promise<Outcome> {
  const hash = argsHash(tool, deps.account, args);

  const token = typeof args.confirm_token === 'string' ? args.confirm_token : undefined;
  if (token) {
    if (!deps.tokens.consume(token, hash))
      throw new UserError('invalid', 'This confirm_token is not valid: it expired, was already used, or the arguments changed. Call again without confirm_token to get a new preview.');
    return { done: await run(true) };
  }

  // 2026 era: the retry of an input_required round carries the answer.
  const answer = inputResponse(ctx.mcpReq.inputResponses, KEY);
  if (answer.kind === 'elicit') {
    const state = ctx.mcpReq.requestState<string>();
    if (answer.action !== 'accept' || answer.content?.confirm !== true) return { cancelled: 'The user did not confirm. Nothing was changed.' };
    if (typeof state !== 'string' || !deps.tokens.consume(state, hash)) throw new UserError('invalid', 'The confirmation expired. Call the tool again.');
    return { done: await run(true) };
  }

  try {
    return { done: await run(false) };
  } catch (err) {
    if (!(err instanceof UserError) || err.code !== 'confirm_required') throw err;
    const preview = err.data?.preview ?? {};
    const message = err.message;

    if (clientCanElicit(deps, ctx)) {
      if (deps.era === 'modern') {
        const state = deps.tokens.issue(hash);
        return {
          pending: inputRequired({
            inputRequests: { [KEY]: inputRequired.elicit({ mode: 'form', message: previewText(message, preview), requestedSchema: confirmSchema }) },
            requestState: state,
          }),
        };
      }
      try {
        const res = await ctx.mcpReq.elicitInput({
          mode: 'form',
          message: previewText(message, preview),
          requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean', title: 'Confirm', description: 'Check to go ahead with the change' } }, required: ['confirm'] },
        });
        if (res.action === 'accept' && res.content?.confirm === true) return { done: await run(true) };
        return { cancelled: 'The user did not confirm. Nothing was changed.' };
      } catch (elicitErr) {
        if (elicitErr instanceof UserError) throw elicitErr;
        // The client advertised elicitation but could not show it: fall back to a token.
      }
    }

    const confirmToken = deps.tokens.issue(hash);
    return {
      pending: {
        content: [
          {
            type: 'text',
            text: `${message}\nNothing has changed yet. Show this preview to the user. Only if they agree, call ${tool} again with the same arguments plus confirm_token: "${confirmToken}" (valid 10 minutes, once).\n${JSON.stringify(preview)}`,
          },
        ],
        structuredContent: { status: 'confirmation_required', summary: message, preview, confirm_token: confirmToken },
      },
    };
  }
}

export const cancelledResult = (message: string): CallToolResult => ({
  content: [{ type: 'text', text: message }],
  structuredContent: { status: 'cancelled', summary: message },
});
