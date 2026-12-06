// One McpServer per connection (serveStdio calls the factory once per
// connection and era). The KeepService, confirmation tokens and cursors are
// shared by the whole process.
import { McpServer } from '@modelcontextprotocol/server';
import { ConfirmationTokens } from '../safety/confirm.ts';
import type { Policy } from '../safety/policy.ts';
import { UserError } from '../services/errors.ts';
import type { KeepService } from '../services/keep.ts';
import type { Era } from './confirm.ts';
import { CursorStore } from './cursors.ts';
import { ICON_64 } from './icon.ts';
import { serverInstructions } from './instructions.ts';
import { LoginFlow, registerLoginTool, type SignIn } from './login.ts';
import { registerPrompts } from './prompts.ts';
import { registerResources } from './resources.ts';
import { NOT_SIGNED_IN } from './results.ts';
import type { ToolHost } from './tools/common.ts';
import { registerExtraTools } from './tools/extra.ts';
import { registerManageTools } from './tools/manage.ts';
import { registerReadTools } from './tools/read.ts';
import { registerWriteTools } from './tools/write.ts';

export interface AppContext {
  version: string;
  policy: Policy;
  /** --tools: only these tool names. */
  tools?: string[] | undefined;
  /** The account set with --account or SUPERKEEP_ACCOUNT, if any. */
  account?: string | undefined;
  /** The service for the signed-in account, or undefined when nobody is signed in. */
  service(): Promise<KeepService | undefined>;
  /** Sign-in in a browser window, for keep_login. Without it keep_login points to the terminal. */
  signIn?: SignIn;
  /** How long keep_login waits per call (tests shorten it). */
  loginWaitMs?: { opened: number; waiting: number };
}

export interface Shared {
  tokens: ConfirmationTokens;
  cursors: CursorStore;
  login: LoginFlow;
}

export const newShared = (): Shared => ({ tokens: new ConfirmationTokens(), cursors: new CursorStore(), login: new LoginFlow() });

function registerTools(server: McpServer, svc: KeepService, app: AppContext, shared: Shared, era: Era, ready?: () => Promise<void>) {
  const host: ToolHost = { server, svc, policy: app.policy, ready, era, tokens: shared.tokens, cursors: shared.cursors, only: app.tools ? new Set(app.tools) : undefined };
  registerReadTools(host);
  registerWriteTools(host);
  registerExtraTools(host);
  registerManageTools(host);
}

/**
 * Stands in for the service until someone signs in, so every tool exists from
 * the start: many clients never reload the tool list during a conversation.
 * Each call first asks for the service again; until there is one, using it
 * answers not_signed_in.
 */
function serviceWhenSignedIn(app: AppContext): { svc: KeepService; ready: () => Promise<void> } {
  let current: KeepService | undefined;
  const svc = new Proxy({} as KeepService, {
    get(_target, prop) {
      // Not a thenable, and no surprises for inspection (util.inspect, Symbol.toPrimitive…).
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      if (!current) throw new UserError('not_signed_in', NOT_SIGNED_IN);
      const value: unknown = Reflect.get(current, prop, current);
      return typeof value === 'function' ? value.bind(current) : value;
    },
  });
  return { svc, ready: async () => void (current ??= await app.service()) };
}

export async function buildServer(app: AppContext, shared: Shared, era: Era): Promise<McpServer> {
  const server = new McpServer(
    {
      name: 'superkeep-mcp',
      title: 'SuperKeep',
      version: app.version,
      websiteUrl: 'https://www.npmjs.com/package/superkeep-mcp',
      icons: [{ src: ICON_64, mimeType: 'image/png', sizes: ['64x64'] }],
    },
    {
      instructions: serverInstructions(app.policy),
      // The lists never change while connected (see serviceWhenSignedIn), and that is what is declared.
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } },
    },
  );
  // Resources and prompts always exist: capabilities cannot be added after
  // connecting, and they work as soon as the user signs in.
  registerResources(server, () => app.service());
  registerPrompts(server);
  // keep_login is always there: to sign in, and to sign in again when Google
  // stops accepting the saved sign-in (a changed password, a revoked token).
  registerLoginTool(server, { flow: shared.login, service: () => app.service(), signIn: app.signIn, account: app.account, waitMs: app.loginWaitMs });
  // An account that cannot be opened (e.g. the keychain cannot be read) must
  // not stop the server from connecting: each call then says what to fix.
  const svc = await app.service().catch(() => undefined);
  if (svc) {
    registerTools(server, svc, app, shared, era);
    return server;
  }

  // Not signed in, or the account cannot be opened: the same tools, answering
  // not_signed_in (or what went wrong) until it works. The tool list never changes.
  const stand = serviceWhenSignedIn(app);
  registerTools(server, stand.svc, app, shared, era, stand.ready);
  return server;
}
