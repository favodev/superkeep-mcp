// keep_login: sign-in without a terminal. The tool opens Google's sign-in page
// in a temporary browser window on the user's computer; the user signs in
// there, the window closes by itself and the token goes to the OS keychain.
// The password never reaches SuperKeep or the model.
//
// Signing in takes the user a minute or two, longer than clients wait for one
// tool call. So the sign-in runs in the background, process-wide, and each
// keep_login call waits a bounded time for it: the first call returns as soon
// as the window is open, so the model can tell the user what to do, and later
// calls wait until it is done.
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { KeepService } from '../services/keep.ts';
import { LOGIN_HINT, errorResult, fail, ok } from './results.ts';

/** retry: false when another window cannot help, e.g. there is no keychain to keep the token in. */
export type SignInOutcome = { ok: true; email: string } | { ok: false; message: string; retry?: boolean };
export type SignIn = (email: string, signal: AbortSignal) => Promise<SignInOutcome>;

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Attempt {
  email: string;
  startedAt: number;
  stop: AbortController;
  outcome?: SignInOutcome;
  done: Promise<void>;
}

/** The one sign-in running in this process, if any. */
export class LoginFlow {
  private current: Attempt | undefined;

  get email(): string | undefined {
    return this.current?.email;
  }

  /** How long the sign-in under way has been waiting for the user. */
  get elapsedMs(): number {
    return this.current ? Date.now() - this.current.startedAt : 0;
  }

  /** Starts a sign-in for this email unless one is already under way for it. True when a new window was opened. */
  start(email: string, signIn: SignIn): boolean {
    if (this.current?.email === email) return false;
    this.current?.stop.abort();
    const stop = new AbortController();
    const attempt: Attempt = { email, startedAt: Date.now(), stop, done: Promise.resolve() };
    attempt.done = signIn(email, stop.signal).then(
      (outcome) => void (attempt.outcome = outcome),
      (err: unknown) => void (attempt.outcome = { ok: false, message: `The sign-in failed: ${err instanceof Error ? err.message : String(err)}` }),
    );
    this.current = attempt;
    return true;
  }

  /** The outcome, if it arrives within `ms`. An outcome is handed out once; then a new sign-in can start. */
  async wait(ms: number, signal?: AbortSignal): Promise<SignInOutcome | undefined> {
    const attempt = this.current;
    if (!attempt) return undefined;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      attempt.done,
      new Promise<void>((r) => (timer = setTimeout(r, ms))),
      new Promise<void>((r) => signal?.addEventListener('abort', (onAbort = () => r()), { once: true })),
    ]);
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    if (!attempt.outcome) return undefined;
    if (this.current === attempt) this.current = undefined;
    return attempt.outcome;
  }

  /** Closes the window of a sign-in under way, and waits a little for its cleanup. */
  async cancel(): Promise<void> {
    const attempt = this.current;
    this.current = undefined;
    if (!attempt) return;
    attempt.stop.abort();
    await Promise.race([attempt.done, new Promise((r) => setTimeout(r, 5000).unref())]);
  }
}

export interface LoginToolOptions {
  flow: LoginFlow;
  /** The service once someone is signed in. */
  service(): Promise<KeepService | undefined>;
  /** Undefined where no window can be opened: the user signs in from a terminal instead. */
  signIn: SignIn | undefined;
  /** The account set with --account or SUPERKEEP_ACCOUNT, if any. */
  account?: string | undefined;
  /** How long a call waits: right after opening the window, and later. */
  waitMs?: { opened: number; waiting: number };
}

const ASK_EMAIL =
  "Ask the user which Google account holds their Keep notes (an email like name@gmail.com), then call keep_login with it. A browser window opens on their computer where they sign in on Google's own page. Never ask for their password: SuperKeep does not need it and never sees it.";

export function registerLoginTool(server: McpServer, opts: LoginToolOptions): void {
  const waits = opts.waitMs ?? { opened: 3000, waiting: 45_000 };
  const connected = (svc: KeepService, again = false) =>
    ok({
      signedIn: true,
      account: svc.email,
      message: again
        ? `Signed in again as ${svc.email}: Google Keep works again. Retry what failed.`
        : `Google Keep is connected as ${svc.email}. The other SuperKeep tools work; start with keep_overview.`,
    });

  server.registerTool(
    'keep_login',
    {
      title: 'Connect Google Keep',
      description:
        "Connects the user's Google Keep (notes, lists, labels) to this chat, or reconnects it. Use it when the user asks to connect Google Keep, or when another SuperKeep tool answers not_signed_in or auth (Google no longer accepts the saved sign-in). A browser window opens on the user's computer, they sign in on Google's own page and the window closes by itself. Keep calling it until it says signedIn (each call waits for them); then the other SuperKeep tools work. The first time it needs the email of the user's Google account; to reconnect it needs none, it signs in again as the same account. When already connected it only checks the connection. Never ask for the password.",
      inputSchema: z.object({
        email: z
          .string()
          .optional()
          .describe("Only to connect for the first time: the user's Google account, like name@gmail.com. Ask the user if you do not know it. Leave it out to reconnect."),
      }),
      outputSchema: z.object({ signedIn: z.boolean(), waiting: z.boolean().optional(), account: z.string().optional(), message: z.string() }),
      annotations: { title: 'Connect Google Keep', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ email: given }, ctx) => {
      const asked = given?.trim().toLowerCase() || undefined;
      if (asked && !EMAIL_RE.test(asked)) return fail('invalid_argument', 'email must be a Google account address, like name@gmail.com.');
      let before: KeepService | undefined;
      try {
        before = await opts.service();
      } catch (err) {
        // E.g. the keychain holding the saved sign-in cannot be read.
        return errorResult(err);
      }

      // Signed in and no sign-in under way: does Google still accept it?
      if (before && !opts.flow.email) {
        const access = await before.checkAccess();
        if (access.ok && asked && asked !== before.email) {
          // Never a window the user did not ask for: models sometimes guess an email.
          return ok({
            signedIn: true,
            account: before.email,
            message: `Google Keep is connected as ${before.email}, not ${asked}. Using another account from the chat is not supported yet: to switch, the user runs \`npx superkeep-mcp login --email ${asked}\` in a terminal and restarts the app.`,
          });
        }
        if (access.ok) return connected(before);
        if (!access.needsSignIn) {
          return ok({
            signedIn: true,
            account: before.email,
            message: `Google Keep is connected as ${before.email}, but Google could not be reached just now (${access.message.slice(0, 160)}). The other tools answer from the local copy; changes may fail until Google answers again.`,
          });
        }
        // Google no longer accepts the saved sign-in: open the window again.
      }
      if (!opts.signIn) {
        const why = before ? 'Google no longer accepts the saved sign-in.' : 'Not signed in.';
        return ok({ signedIn: false, message: `${why} ${LOGIN_HINT} SuperKeep never asks for the Google password in the chat.` });
      }

      // Reconnecting is always for the account SuperKeep uses, whatever email was passed.
      const email = before?.email ?? asked ?? opts.flow.email;
      if (!email) return ok({ signedIn: false, message: ASK_EMAIL });
      const opened = opts.flow.start(email, opts.signIn);
      const token = ctx.mcpReq._meta?.progressToken;
      let ticks = 0;
      const progress =
        token === undefined
          ? undefined
          : setInterval(() => {
              ctx.mcpReq
                .notify({ method: 'notifications/progress', params: { progressToken: token, progress: ++ticks, message: 'Waiting for the user to sign in in the browser window' } })
                .catch(() => {});
            }, 10_000);
      let outcome: SignInOutcome | undefined;
      try {
        outcome = await opts.flow.wait(opened ? waits.opened : waits.waiting, ctx.mcpReq.signal);
      } finally {
        clearInterval(progress);
      }

      if (!outcome) {
        // Keep the user out of the loop: the model tells them once, then waits
        // here call after call until the window closes, and goes on by itself.
        const minutes = Math.floor(opts.flow.elapsedMs / 60_000);
        const message = opened
          ? `${before ? 'Google no longer accepts the saved sign-in, so a' : 'A'} browser window opened on the user's computer with Google's sign-in page. Tell the user now, in one short message: sign in as ${email} there and accept; the window closes by itself. SuperKeep never sees the password. Then call keep_login again right away, without waiting for a reply: it returns as soon as they finish.`
          : minutes < 5
            ? `Still waiting for the user to finish signing in as ${email} (the window closes by itself when done). Call keep_login again to keep waiting.`
            : `The user has not finished signing in after ${minutes} minutes. Ask whether they could sign in as ${email} in the browser window, and call keep_login again when they answer. The window closes by itself after 10 minutes without a sign-in; keep_login then opens a new one.`;
        return ok({ signedIn: false, waiting: true, account: email, message });
      }
      if (!outcome.ok) {
        return ok({
          signedIn: false,
          account: email,
          message:
            outcome.retry === false
              ? `${outcome.message} Tell the user; another sign-in window cannot help until this is fixed.`
              : `${outcome.message} Call keep_login again to open a new window. If it keeps failing, ask the user to run \`npx superkeep-mcp login --manual\` in a terminal, then call keep_login again.`,
        });
      }

      const svc = await opts.service();
      if (!svc) return ok({ signedIn: false, account: email, message: `Signed in as ${email}, but SuperKeep is set to use ${opts.account ?? 'another account'} (the Google account setting, --account or SUPERKEEP_ACCOUNT). Change that setting to ${email}, or sign in as ${opts.account ?? 'that account'}.` });
      if (svc.email !== email) {
        return ok({ signedIn: true, account: svc.email, message: `Signed in as ${email}, but SuperKeep is set to use ${svc.email} (the Google account setting, --account or SUPERKEEP_ACCOUNT), so the tools use ${svc.email}.` });
      }
      if (before) {
        const access = await svc.checkAccess();
        if (!access.ok && access.needsSignIn) {
          return ok({
            signedIn: false,
            account: email,
            message: `Signed in again as ${email}, but Google still refuses access to Keep (${access.message.slice(0, 160)}). With a work or school account, an administrator may have turned Keep off. Do not open another window; tell the user.`,
          });
        }
      }
      return connected(svc, !!before);
    },
  );
}
