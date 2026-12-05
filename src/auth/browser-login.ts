// Sign-in without copying cookies by hand.
//
// Google refuses sign-in in a browser started with a DevTools port,
// so the user signs in in a normal browser window: a fresh, temporary profile,
// no automation, no sync and no extensions. The window writes Chromium's own
// network log (--log-net-log, a support feature the page cannot see), with
// cookies included. The log is read while the browser runs, and the sign-in
// cookie shows up in it the moment Google sets it. Then the window is closed
// and the temporary folder, which holds a signed-in Google session, is deleted.
//
// The log holds headers, never request bodies, so the password is not in it.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface BrowserInfo {
  name: string;
  exe: string;
}

/** Chromium browsers installed here, best first. SUPERKEEP_BROWSER picks one by path. */
export function findBrowsers(env: NodeJS.ProcessEnv = process.env): BrowserInfo[] {
  const found: BrowserInfo[] = [];
  const add = (name: string, exe: string | undefined) => {
    if (exe && !found.some((b) => b.exe === exe) && existsSync(exe)) found.push({ name, exe });
  };
  if (env.SUPERKEEP_BROWSER) add('your browser', env.SUPERKEEP_BROWSER);
  if (process.platform === 'win32') {
    const pf = env.ProgramFiles ?? 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA;
    for (const base of [pf, pf86, local]) if (base) add('Chrome', join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    for (const base of [local, pf, pf86]) if (base) add('Brave', join(base, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
    for (const base of [pf86, pf]) add('Edge', join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  } else if (process.platform === 'darwin') {
    for (const [name, app] of [
      ['Chrome', 'Google Chrome'],
      ['Brave', 'Brave Browser'],
      ['Edge', 'Microsoft Edge'],
      ['Chromium', 'Chromium'],
    ] as const)
      add(name, `/Applications/${app}.app/Contents/MacOS/${app}`);
  } else {
    const dirs = (env.PATH ?? '/usr/bin').split(':');
    for (const [name, bin] of [
      ['Chrome', 'google-chrome'],
      ['Chrome', 'google-chrome-stable'],
      ['Chromium', 'chromium'],
      ['Chromium', 'chromium-browser'],
      ['Brave', 'brave-browser'],
      ['Edge', 'microsoft-edge'],
    ] as const)
      for (const dir of dirs) add(name, join(dir, bin));
  }
  return found;
}

export interface CaptureOptions {
  browser: BrowserInfo;
  url: string;
  /** Name of the cookie to capture. */
  cookie: string;
  /** Only a value that starts with this counts. */
  valuePrefix?: string;
  /** How long the user has to sign in. */
  timeoutMs?: number;
  /** Cancels the capture: the window is closed and nothing is kept. */
  signal?: AbortSignal;
}

export interface CaptureResult {
  value: string | undefined;
  /** Why there is no value. */
  reason?: 'timeout' | 'closed' | 'cancelled' | 'browser_failed';
  /** What happened and when, without secrets. */
  steps: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The last value of a cookie in a piece of network log: in a Set-Cookie
 * response header or a Cookie request header. A value cut off at the end of
 * the text does not count, and neither does a cookie whose name only ends
 * with this one.
 */
export function cookieFromNetLog(text: string, name: string, valuePrefix = ''): string | undefined {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(String.raw`(?<![\w-])${n}=((?:[^;"\\\s]|\\/)+)(?=[;"\\\s])`, 'g');
  let found: string | undefined;
  for (const m of text.matchAll(re)) {
    const value = m[1]!.replace(/\\\//g, '/');
    if (value.startsWith(valuePrefix)) found = value;
  }
  return found;
}

/** Reads what the browser appended to its network log since the last call. */
class LogTail {
  private fh: FileHandle | undefined;
  private offset = 0;
  private carry = '';
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  /** New text, with the end of the previous text in front so a header split between reads is still whole. */
  async read(): Promise<string> {
    this.fh ??= await open(this.file, 'r').catch(() => undefined);
    if (!this.fh) return '';
    const { size } = await this.fh.stat();
    if (size <= this.offset) return '';
    const buf = Buffer.alloc(size - this.offset);
    const { bytesRead } = await this.fh.read(buf, 0, buf.length, this.offset);
    this.offset += bytesRead;
    const text = this.carry + buf.subarray(0, bytesRead).toString('utf8');
    this.carry = text.slice(-8192);
    return text;
  }

  async close(): Promise<void> {
    await this.fh?.close().catch(() => {});
  }
}

/** Hosts built on Electron export a crash-handler pipe the browser must not inherit. */
function browserEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CHROME_CRASHPAD_PIPE_NAME;
  return env;
}

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

async function kill(child: ChildProcess): Promise<void> {
  if (!running(child) || !child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else child.kill('SIGKILL');
  await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)]);
}

export async function captureCookie(opts: CaptureOptions): Promise<CaptureResult> {
  const steps: string[] = [];
  const started = Date.now();
  const at = () => `${Math.round((Date.now() - started) / 1000)}s`;
  const dir = await mkdtemp(join(tmpdir(), 'superkeep-login-'));
  const tail = new LogTail(join(dir, 'netlog.json'));
  let child: ChildProcess | undefined;
  try {
    child = spawn(
      opts.browser.exe,
      [
        `--user-data-dir=${join(dir, 'profile')}`,
        `--log-net-log=${join(dir, 'netlog.json')}`,
        '--net-log-capture-mode=IncludeSensitive',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        '--disable-extensions',
        '--new-window',
        opts.url,
      ],
      { stdio: 'ignore', env: browserEnv() },
    );
    let failed = '';
    child.on('error', (err) => (failed = err.message));
    const deadline = started + (opts.timeoutMs ?? 15 * 60_000);
    const look = async () => cookieFromNetLog(await tail.read(), opts.cookie, opts.valuePrefix);
    for (;;) {
      await sleep(400);
      if (failed) {
        steps.push(`the browser did not start: ${failed}`);
        return { value: undefined, reason: 'browser_failed', steps };
      }
      // Read after checking the window, so a cookie set just before it closed is not missed.
      const alive = running(child);
      const value = await look();
      if (value) {
        steps.push(`sign-in cookie seen at ${at()}`);
        return { value, steps };
      }
      if (opts.signal?.aborted) {
        steps.push(`cancelled at ${at()}`);
        return { value: undefined, reason: 'cancelled', steps };
      }
      if (!alive) {
        steps.push(`window closed at ${at()}`);
        return { value: undefined, reason: 'closed', steps };
      }
      if (Date.now() > deadline) {
        steps.push(`timed out at ${at()}`);
        return { value: undefined, reason: 'timeout', steps };
      }
    }
  } finally {
    await tail.close();
    if (child) await kill(child);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => steps.push('could not delete the temporary profile'));
  }
}
