#!/usr/bin/env node
// superkeep-mcp: Google Keep for MCP clients.
//
//   superkeep-mcp [serve] [options]   run the MCP server on stdio (default)
//   superkeep-mcp login               sign in (a temporary browser window)
//   superkeep-mcp logout              forget the account on this computer
//   superkeep-mcp status              what is signed in and cached (no network)
//   superkeep-mcp doctor              check every step, with fixes
//
// In serve mode stdout belongs to the protocol: everything else goes to stderr.
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { assertKeychain, deleteCredential, loadCredential, osKeychain } from '../auth/keychain.ts';
import { AuthError } from '../auth/provider.ts';
import { buildServer, newShared, type AppContext } from '../mcp/server.ts';
import { Policy, defaultPolicy } from '../safety/policy.ts';
import type { KeepService } from '../services/keep.ts';
import { accountDir, dataRoot } from '../store/paths.ts';
import { pickAccount, readAccounts, removeAccount } from './accounts.ts';
import { ConfigError, parseServe } from './config.ts';
import { login } from './login.ts';
import { browserSignIn } from './sign-in.ts';
import { openAccount, VERSION } from './runtime.ts';

const HELP = `superkeep-mcp ${VERSION}: Google Keep for MCP clients

Usage:
  superkeep-mcp [serve] [options]  Run the MCP server on stdio (default)
  superkeep-mcp login [--email you@gmail.com] [--manual] [--no-browser]
  superkeep-mcp logout [--account you@gmail.com]
  superkeep-mcp status [--account …]
  superkeep-mcp doctor [--account …]

Serve options (or the SUPERKEEP_* variable in brackets):
  --account <email>           Account to use when several are signed in [SUPERKEEP_ACCOUNT]
  --read-only                 Only read tools [SUPERKEEP_READ_ONLY=1]
  --toolsets a,b              core,write,lists,labels,history (default) [SUPERKEEP_TOOLSETS]
  --enable danger             Add toolsets, e.g. permanent deletion [SUPERKEEP_ENABLE]
  --tools a,b                 Only these tools [SUPERKEEP_TOOLS]
  --scope-label <name>        Write only to notes with this label [SUPERKEEP_SCOPE_LABEL]
  --protect-label <name>      Never change notes with this label [SUPERKEEP_PROTECT_LABELS]
  --hide-label <name>         Never show notes with this label [SUPERKEEP_HIDE_LABELS]
  --foreign-notes mark|hide   Notes shared with you: flag them or hide them [SUPERKEEP_FOREIGN_NOTES]
  --confirm-threshold <n>     Ask before changing more than n notes or items (10) [SUPERKEEP_CONFIRM_THRESHOLD]
  --max-batch <n>             Most notes per call (50) [SUPERKEEP_MAX_BATCH]
  --journal-days <n>          Days of undo history (30) [SUPERKEEP_JOURNAL_DAYS]
`;

const err = (line: string) => process.stderr.write(`${line}\n`);

async function serve(argv: string[]): Promise<void> {
  const config = parseServe(argv);
  const policy = new Policy(config.policy);
  let svc: KeepService | undefined;
  let pending: Promise<KeepService | undefined> | undefined;
  const app: AppContext = {
    version: VERSION,
    policy,
    tools: config.tools,
    account: config.account,
    signIn: (email, signal) => browserSignIn(email, signal),
    async service() {
      if (svc) return svc;
      pending ??= (async () => {
        const email = await pickAccount(config.account);
        if (!email) return undefined;
        return (await openAccount(email, policy))?.svc;
      })().finally(() => (pending = undefined));
      svc = await pending;
      return svc;
    },
  };
  const shared = newShared();
  const handle = serveStdio((ctx) => buildServer(app, shared, ctx.era), { onerror: (e) => err(`superkeep-mcp: ${e.message}`) });

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    // A sign-in window left open would keep a signed-in temporary profile on disk.
    await shared.login.cancel();
    await svc?.flush().catch(() => {});
    await handle.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
}

async function status(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { account: { type: 'string' } } });
  const accounts = await readAccounts();
  console.log(`superkeep-mcp ${VERSION}`);
  console.log(`Data folder: ${dataRoot()}`);
  if (!accounts.accounts.length) {
    console.log('Not signed in. Run `superkeep-mcp login`.');
    return 1;
  }
  for (const email of values.account ? [values.account.toLowerCase()] : accounts.accounts) {
    const mark = email === accounts.default ? ' (default)' : '';
    const cred = loadCredential(osKeychain, email);
    console.log(`\n${email}${mark}`);
    console.log(`  Keychain: ${cred ? `signed in since ${cred.createdAt.slice(0, 10)}` : 'no credential (run login)'}`);
    if (!cred) continue;
    const rt = await openAccount(email, defaultPolicy());
    const last = rt?.svc.lastSyncAt;
    console.log(`  Local copy: ${last ? `synced ${new Date(last).toISOString()}` : 'not synced yet'}`);
    if (rt && last) {
      const t = rt.svc.overview().totals;
      console.log(`  ${t.notes} notes, ${t.lists} lists, ${t.archived} archived, ${t.trashed} in trash, ${rt.svc.labels().length} labels`);
      console.log(`  Undo history: ${(await rt.svc.history(1000)).length} changes`);
    }
  }
  return 0;
}

async function folderSize(dir: string): Promise<number> {
  let total = 0;
  for (const f of await readdir(dir).catch(() => [])) total += (await stat(join(dir, f)).catch(() => ({ size: 0 }))).size;
  return total;
}

async function doctor(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { account: { type: 'string' } } });
  let failed = 0;
  const check = (ok: boolean, label: string, fix?: string) => {
    console.log(`${ok ? '✓' : '✗'} ${label}`);
    if (!ok) {
      failed++;
      if (fix) console.log(`  → ${fix}`);
    }
    return ok;
  };
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  check(major > 22 || (major === 22 && minor >= 12), `Node.js ${process.versions.node}`, 'Install Node.js 22.12 or newer.');

  try {
    assertKeychain(osKeychain);
    check(true, 'System keychain');
  } catch (e) {
    // The message says what to install or unlock on this platform.
    check(false, 'System keychain', (e as Error).message);
    return 1;
  }

  const email = await pickAccount(values.account);
  if (!check(!!email, email ? `Account ${email}` : 'Account', 'Run `superkeep-mcp login`.')) return 1;
  if (!check(!!loadCredential(osKeychain, email!), 'Stored credential', 'Run `superkeep-mcp login` again.')) return 1;

  const rt = await openAccount(email!, defaultPolicy());
  try {
    await rt!.provider.accessToken();
    check(true, 'Google sign-in (access token)');
  } catch (e) {
    check(false, 'Google sign-in (access token)', e instanceof AuthError && e.needsSignIn ? `${e.message} Run \`superkeep-mcp login\` again.` : (e as Error).message);
    return 1;
  }
  try {
    const started = Date.now();
    await rt!.svc.refresh(true);
    await rt!.svc.flush();
    const t = rt!.svc.overview().totals;
    check(true, `Keep sync in ${Date.now() - started} ms: ${t.notes + t.lists + t.archived} notes`);
  } catch (e) {
    check(false, 'Keep sync', (e as Error).message);
  }
  const size = await folderSize(rt!.dir);
  check(true, `Encrypted local copy: ${(size / 1024).toFixed(0)} KB in ${rt!.dir}`);
  console.log(failed ? `\n${failed} problem${failed === 1 ? '' : 's'} found.` : '\nEverything works.');
  return failed ? 1 : 0;
}

async function logout(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { account: { type: 'string' } } });
  const email = await pickAccount(values.account);
  if (!email) {
    console.log('No account is signed in.');
    return 0;
  }
  const hadKey = deleteCredential(osKeychain, email);
  await rm(accountDir(email), { recursive: true, force: true });
  await removeAccount(email);
  console.log(`Signed out ${email}: ${hadKey ? 'removed the keychain entries, ' : ''}deleted the local copy and the undo history.`);
  console.log('The token no longer exists on this computer. To invalidate it on Google\'s side as well, change your Google password.');
  return 0;
}

async function main(): Promise<void> {
  const [first, ...rest] = process.argv.slice(2);
  const flagCommands = ['--help', '-h', '--version', '-v'];
  const command = first && (!first.startsWith('-') || flagCommands.includes(first)) ? first : 'serve';
  const args = command === first ? rest : process.argv.slice(2);
  try {
    switch (command) {
      case 'serve':
        return await serve(args);
      case 'login': {
        const { values } = parseArgs({ args, options: { email: { type: 'string' }, manual: { type: 'boolean' }, 'no-browser': { type: 'boolean' } } });
        process.exitCode = await login({ email: values.email, manual: values.manual, browser: !values['no-browser'] });
        return;
      }
      case 'logout':
        process.exitCode = await logout(args);
        return;
      case 'status':
        process.exitCode = await status(args);
        return;
      case 'doctor':
        process.exitCode = await doctor(args);
        return;
      case 'help':
      case '--help':
      case '-h':
        console.log(HELP);
        return;
      case 'version':
      case '--version':
      case '-v':
        console.log(VERSION);
        return;
      default:
        err(`Unknown command "${command}".\n\n${HELP}`);
        process.exitCode = 2;
    }
  } catch (e) {
    if (e instanceof ConfigError) {
      err(`superkeep-mcp: ${e.message}\nSee superkeep-mcp --help.`);
      process.exitCode = 2;
      return;
    }
    err(`superkeep-mcp: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

await main();
