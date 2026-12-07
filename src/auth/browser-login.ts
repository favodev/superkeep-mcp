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
// The folder must not outlive the sign-in, whatever ends it:
//   - the normal ways out (signed in, closed, cancelled, timed out) delete it;
//   - if the process exits while the window is open, it is deleted on the way out;
//   - if the process is killed (nothing runs then), the next start deletes it:
//     the folder names the process that made it, and a folder whose process is
//     gone, or that is older than any sign-in can last, is swept.
//
// The log holds headers, never request bodies, so the password is not in it.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
  private offset = 0;
  private carry = '';
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  /**
   * New text, with the end of the previous text in front so a header split
   * between reads is still whole. The file is opened for each read and closed
   * again: a handle kept open would keep the folder from being deleted when
   * the process exits with the window open (checked on Windows).
   */
  async read(): Promise<string> {
    const fh = await open(this.file, 'r').catch(() => undefined);
    if (!fh) return '';
    try {
      const { size } = await fh.stat();
      if (size <= this.offset) return '';
      const buf = Buffer.alloc(size - this.offset);
      const { bytesRead } = await fh.read(buf, 0, buf.length, this.offset);
      this.offset += bytesRead;
      const text = this.carry + buf.subarray(0, bytesRead).toString('utf8');
      this.carry = text.slice(-8192);
      return text;
    } finally {
      await fh.close().catch(() => {});
    }
  }
}

/** Hosts built on Electron export a crash-handler pipe the browser must not inherit. */
function browserEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CHROME_CRASHPAD_PIPE_NAME;
  return env;
}

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

/**
 * Ends the browser together with every process it started. A helper process
 * left alive for an instant can write into the profile once more, after the
 * folder was deleted, and bring part of it back (seen on Linux).
 */
function killNow(child: ChildProcess): void {
  if (!running(child) || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  // The browser was started as the leader of its own process group (see
  // OWN_GROUP): a negative id sends the signal to the whole group.
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/**
 * Outside Windows the browser gets a process group of its own, so that it can
 * be ended as a whole. Not on Windows: there taskkill ends the tree, and a
 * browser that stays in this process's job is closed by Windows itself when
 * this process is killed.
 */
const OWN_GROUP = process.platform !== 'win32';

async function kill(child: ChildProcess): Promise<void> {
  if (!running(child) || !child.pid) return;
  killNow(child);
  await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)]);
}

/**
 * Deletes a sign-in folder without the event loop, for the way out of the
 * process. The files of a browser that was closed an instant ago stay locked
 * for a moment (about 100 ms on Windows, where rmSync's own retries do not
 * cover it), so this tries for up to two seconds. The profile goes first and
 * the owner file last: whatever cannot go now still names a process that is
 * gone, and the next start deletes it.
 */
function removeNow(dir: string): boolean {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      rmSync(join(dir, 'profile'), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    } catch {
      Atomics.wait(pause, 0, 0, 100);
      continue;
    }
    // Gone, and still gone a moment later: nothing wrote it back.
    Atomics.wait(pause, 0, 0, 100);
    if (!existsSync(dir)) return true;
  }
  return false;
}

/**
 * Deletes a sign-in folder and makes sure it stays deleted: it looks again
 * until the folder has been away for a moment, and deletes whatever a process
 * on its way out wrote back. False when it could not be deleted.
 */
async function removeForGood(dir: string): Promise<boolean> {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
  for (let quiet = 0, round = 0; quiet < 3 && round < 20; round++) {
    await sleep(100);
    if (!existsSync(dir)) quiet++;
    else {
      quiet = 0;
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
  }
  return !existsSync(dir);
}

const LOGIN_PREFIX = 'superkeep-login-';
const OWNER_FILE = 'owner.pid';
/**
 * How long the window waits for the sign-in. The temporary folder holds a
 * whole Google web session while it is open, so not longer than a sign-in with
 * two-step verification needs.
 */
const SIGN_IN_MS = 10 * 60_000;
/** Longer than a sign-in may last, so a folder this old belongs to no running one. */
const STALE_MS = 60 * 60_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // No permission to signal it means it exists.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Deletes sign-in folders that a killed process left behind: each holds a
 * signed-in Google session. A folder goes when the process that made it is no
 * longer running, or when it is older than any sign-in can last. Runs at every
 * start and before each sign-in. Returns how many it deleted.
 */
export async function sweepStaleLogins(opts: { dir?: string; staleMs?: number; now?: number } = {}): Promise<number> {
  const root = opts.dir ?? tmpdir();
  const cutoff = (opts.now ?? Date.now()) - (opts.staleMs ?? STALE_MS);
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(LOGIN_PREFIX)) continue;
    const path = join(root, name);
    try {
      const info = await stat(path);
      if (!info.isDirectory()) continue;
      const owner = Number((await readFile(join(path, OWNER_FILE), 'utf8').catch(() => '')).trim());
      const orphan = Number.isInteger(owner) && owner > 0 && !alive(owner);
      if (!orphan && Math.max(info.mtimeMs, info.birthtimeMs) > cutoff) continue;
      await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      removed++;
    } catch {
      // Still open in a browser, or gone already: the next sweep looks again.
    }
  }
  return removed;
}

export async function captureCookie(opts: CaptureOptions): Promise<CaptureResult> {
  const steps: string[] = [];
  const started = Date.now();
  const at = () => `${Math.round((Date.now() - started) / 1000)}s`;
  await sweepStaleLogins();
  const dir = await mkdtemp(join(tmpdir(), LOGIN_PREFIX));
  await writeFile(join(dir, OWNER_FILE), String(process.pid)).catch(() => {});
  const tail = new LogTail(join(dir, 'netlog.json'));
  let child: ChildProcess | undefined;
  // The process may end with the window still open (the app quits, the
  // terminal closes): nothing asynchronous runs then, so the window and the
  // folder go here, on the way out.
  const onExit = () => {
    try {
      if (child) killNow(child);
    } catch {
      // nothing more to do while exiting
    }
    removeNow(dir);
  };
  process.once('exit', onExit);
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
      { stdio: 'ignore', env: browserEnv(), detached: OWN_GROUP },
    );
    let failed = '';
    child.on('error', (err) => (failed = err.message));
    const deadline = started + (opts.timeoutMs ?? SIGN_IN_MS);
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
    process.off('exit', onExit);
    if (child) await kill(child);
    if (!(await removeForGood(dir))) steps.push('could not delete the temporary profile');
  }
}
