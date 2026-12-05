// SuperKeep started the way Codex starts MCP servers: with only the
// environment variables Codex lets through (codex-rs/rmcp-client/src/utils.rs
// and codex-rs/protocol/src/shell_environment.rs in openai/codex). The real
// keychain and the real sign-in window must work with them on Windows and
// macOS. On Linux they cannot, so SuperKeep must say which variables to add
// with env_vars, and work once they are added.
// Not part of `npm test` (it opens windows); run with `npm run test:system`.
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LINUX_SESSION_VARS } from '../../src/auth/session-env.ts';

const UNIX = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'USER', '__CF_USER_TEXT_ENCODING', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ'];
const WINDOWS = ['PATH', 'PATHEXT', 'SHELL', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'USERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'POWERSHELL', 'PWSH'];

/** The environment Codex gives a server, plus the variables a config's env_vars adds. */
function codexEnv(envVars: readonly string[] = []): NodeJS.ProcessEnv {
  const allowed = [...(process.platform === 'win32' ? WINDOWS : UNIX), ...envVars].map((v) => v.toUpperCase());
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => allowed.includes(k.toUpperCase())));
}

const child = fileURLToPath(new URL('./codex-child.ts', import.meta.url));
async function runAsCodex(envVars: readonly string[] = []): Promise<{ keychain: string; window: string }> {
  const { stdout } = await promisify(execFile)(process.execPath, ['--no-warnings', child, url], { env: codexEnv(envVars), timeout: 100_000 });
  return JSON.parse(stdout.trim().split('\n').pop()!);
}

let server: Server;
let url: string;
beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'oauth_token=oauth2_4/system-test-value; Path=/; HttpOnly' });
    res.end('<!doctype html><title>SuperKeep system test</title><p>SuperKeep system test page.</p>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe(`started like Codex starts it (${process.platform})`, () => {
  it.skipIf(process.platform === 'linux')('the keychain and the sign-in window work with only the variables Codex passes', async () => {
    expect(await runAsCodex()).toEqual({ keychain: 'ok', window: 'ok' });
  }, 110_000);

  it.runIf(process.platform === 'linux')('on Linux, says which variables to add instead of opening anything', async () => {
    const out = await runAsCodex();
    expect(out.keychain).toContain('started without DBUS_SESSION_BUS_ADDRESS or XDG_RUNTIME_DIR');
    expect(out.keychain).toContain('env_vars = [');
    expect(out.window).toContain('without DISPLAY or WAYLAND_DISPLAY');
  }, 110_000);

  it.runIf(process.platform === 'linux')('on Linux, works once env_vars passes the variables the message names', async () => {
    expect(await runAsCodex(LINUX_SESSION_VARS)).toEqual({ keychain: 'ok', window: 'ok' });
  }, 110_000);
});
