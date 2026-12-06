// Confirmation for risky changes, in the best way the client supports:
//
//   2026-07-28 era, client with elicitation → input_required with a form
//   2025 era, client with elicitation       → elicitation/create (push)
//   otherwise                               → preview + confirm_token
//
// The first two are shown by the app itself, so the person answers. The last
// one goes through the model: it is told to show the preview and to call again
// only when the person agrees, which SuperKeep cannot check. Strict mode
// (SUPERKEEP_STRICT_CONFIRM) refuses the change there instead.
//
// The service decides WHEN confirmation is needed (UserError confirm_required);
// this file only decides HOW to ask. Tokens are random, single use, bound to
// the account, the exact arguments and the preview that was shown, so one
// cannot be reused for a different change, and a change whose notes moved on
// after the preview is asked again instead of made. requestState carries only
// such a token, looked up on the server: a forged or replayed state is rejected.
import { CLIENT_CAPABILITIES_META_KEY, inputRequired, inputResponse, type CallToolResult, type InputRequiredResult, type McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { argsHash, previewFingerprint, type Confirmed, type ConfirmationTokens } from '../safety/confirm.ts';
import { UserError } from '../services/errors.ts';

export type Era = 'legacy' | 'modern';

export interface ConfirmDeps {
  era: Era;
  server: McpServer;
  tokens: ConfirmationTokens;
  account: string;
  /** Only confirmations the app shows by itself count; without one the change is refused. */
  strict?: boolean | undefined;
}

const KEY = 'confirm';
const confirmSchema = z.object({ confirm: z.boolean().describe('Check to go ahead with the change') });
const CANCELLED = 'The user did not confirm. Nothing was changed.';
/** Times the app's window is shown again in one call when the notes keep changing under it. */
const MAX_ROUNDS = 3;

type Outcome<T> = { done: T } | { cancelled: string } | { pending: CallToolResult | InputRequiredResult };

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
 * the service answers confirm_required, the user is asked and `run` is called
 * again with the fingerprint of the preview they agreed to. The service makes
 * the change only if it still matches that preview.
 */
export async function confirmable<T>(
  deps: ConfirmDeps,
  ctx: ServerContext,
  tool: string,
  args: Record<string, unknown>,
  run: (confirmed: Confirmed) => Promise<T>,
): Promise<Outcome<T>> {
  const hash = argsHash(tool, deps.account, args);
  let confirmed: Confirmed = false;

  const token = typeof args.confirm_token === 'string' ? args.confirm_token : undefined;
  if (token) {
    confirmed = deps.tokens.consume(token, hash);
    if (!confirmed) throw new UserError('invalid', 'This confirm_token is not valid: it expired, was already used, or the arguments changed. Call again without confirm_token to get a new preview.');
  } else {
    // 2026 era: the retry of an input_required round carries the answer.
    const answer = inputResponse(ctx.mcpReq.inputResponses, KEY);
    if (answer.kind === 'elicit') {
      if (answer.action !== 'accept' || answer.content?.confirm !== true) return { cancelled: CANCELLED };
      const state = ctx.mcpReq.requestState<string>();
      confirmed = typeof state === 'string' ? deps.tokens.consume(state, hash) : undefined;
      if (!confirmed) throw new UserError('invalid', 'The confirmation expired. Call the tool again.');
    }
  }

  for (let round = 0; ; round++) {
    let ask: UserError;
    try {
      return { done: await run(confirmed) };
    } catch (err) {
      if (!(err instanceof UserError) || err.code !== 'confirm_required') throw err;
      ask = err;
    }
    const preview = ask.data?.preview ?? {};
    const fingerprint = previewFingerprint(ask.message, preview);
    // Confirmed, but for a preview that is no longer true: say so and ask again.
    const message = typeof confirmed === 'string' ? `${ask.message} The notes changed after the last preview, so nothing was done yet.` : ask.message;

    if (clientCanElicit(deps, ctx)) {
      if (deps.era === 'modern') {
        return {
          pending: inputRequired({
            inputRequests: { [KEY]: inputRequired.elicit({ mode: 'form', message: previewText(message, preview), requestedSchema: confirmSchema }) },
            requestState: deps.tokens.issue(hash, fingerprint),
          }),
        };
      }
      if (round >= MAX_ROUNDS) throw new UserError('conflict', 'The notes kept changing while waiting for the confirmation. Nothing was changed; try again.');
      try {
        const res = await ctx.mcpReq.elicitInput({
          mode: 'form',
          message: previewText(message, preview),
          requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean', title: 'Confirm', description: 'Check to go ahead with the change' } }, required: ['confirm'] },
        });
        if (res.action !== 'accept' || res.content?.confirm !== true) return { cancelled: CANCELLED };
        confirmed = fingerprint;
        continue;
      } catch (elicitErr) {
        if (elicitErr instanceof UserError) throw elicitErr;
        // The client advertised elicitation but could not show it: fall back to a token.
      }
    }

    if (deps.strict)
      throw new UserError(
        'unsupported',
        `${ask.message} This needs the user's confirmation, and this app cannot show SuperKeep's confirmation window, so nothing was changed. The user can make the change in Google Keep, or allow confirmations through the chat by turning off strict confirmation (SUPERKEEP_STRICT_CONFIRM).`,
        { preview },
      );

    const confirmToken = deps.tokens.issue(hash, fingerprint);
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
