// Runs the eval tasks with Claude Code in headless mode against the real
// server backed by the simulated Keep, then checks the final state. Not part
// of `npm test`: each task is a real model session.
//
//   node --no-warnings test/evals/run.ts [--only id,id] [--model sonnet] [--concurrency 4] [--timeout 300]
//
// Finds Claude Code through SUPERKEEP_EVAL_CLAUDE, then the VS Code
// extension, then `claude` on the PATH. Transcripts and a summary go to
// build/evals/<time>/.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { ViewCache } from '../../src/services/views.ts';
import { FakeKeep } from '../fake-keep/fake-keep.ts';
import { makePng } from '../helpers.ts';
import { buildSeed, EVAL_ACCOUNT } from './seed.ts';
import { TASKS, type EvalTask, type Outcome } from './tasks.ts';

const { values: opts } = parseArgs({
  options: {
    only: { type: 'string' },
    model: { type: 'string', default: 'sonnet' },
    concurrency: { type: 'string', default: '4' },
    timeout: { type: 'string', default: '300' },
  },
});

const root = fileURLToPath(new URL('../..', import.meta.url));
const server = join(root, 'test', 'evals', 'fake-server.ts');
const out = join(root, 'build', 'evals', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
mkdirSync(out, { recursive: true });

function findClaude(): string {
  if (process.env.SUPERKEEP_EVAL_CLAUDE) return process.env.SUPERKEEP_EVAL_CLAUDE;
  const ext = join(homedir(), '.vscode', 'extensions');
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  if (existsSync(ext)) {
    const dirs = readdirSync(ext)
      .filter((d) => d.startsWith('anthropic.claude-code-'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const d of dirs) {
      const p = join(ext, d, 'resources', 'native-binary', exe);
      if (existsSync(p)) return p;
    }
  }
  return 'claude';
}

async function viewsOf(state: ReturnType<FakeKeep['toJSON']>) {
  const engine = new SyncEngine(FakeKeep.fromJSON(structuredClone(state)));
  await engine.sync();
  const cache = new ViewCache(EVAL_ACCOUNT);
  cache.rebuild(engine.state);
  return { views: [...cache.views.values()], labels: [...engine.state.labels.values()].map((l) => l.name ?? '') };
}

interface Result {
  id: string;
  pass: boolean;
  why?: string;
  turns?: number;
  seconds: number;
  costUsd?: number;
  tools: string[];
  answer: string;
}

function kill(pid: number | undefined) {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else process.kill(pid, 'SIGKILL');
}

async function runTask(claude: string, task: EvalTask, seed: ReturnType<FakeKeep['toJSON']>, before: Awaited<ReturnType<typeof viewsOf>>): Promise<Result> {
  const dir = mkdtempSync(join(tmpdir(), `superkeep-eval-${task.id}-`));
  const stateFile = join(dir, 'state.json');
  writeFileSync(stateFile, JSON.stringify(seed));
  const mcpFile = join(dir, 'mcp.json');
  const flags = [...(task.signedOut ? ['--signed-out'] : []), ...(task.revoked ? ['--revoked'] : []), ...(task.enable ? ['--enable', task.enable.join(',')] : [])];
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { superkeep: { command: process.execPath, args: ['--no-warnings', server, stateFile, ...flags] } } }));
  // Files the task talks about, in its own folder ({dir} in the prompt).
  for (const name of task.images ?? []) writeFileSync(join(dir, name), makePng(320, 240));
  const prompt = task.prompt.replaceAll('{dir}', dir);

  const args = ['-p', prompt, '--mcp-config', mcpFile, '--strict-mcp-config', '--tools', '', '--allowedTools', 'mcp__superkeep', '--model', opts.model!, '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', 'project'];
  const started = Date.now();
  const lines: string[] = [];
  let stderr = '';
  let timedOut = false;
  await new Promise<void>((resolve) => {
    const child = spawn(claude, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop()!;
      lines.push(...parts.filter(Boolean));
    });
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    const timer = setTimeout(() => {
      timedOut = true;
      kill(child.pid);
    }, Number(opts.timeout) * 1000);
    child.on('close', () => {
      clearTimeout(timer);
      if (buf.trim()) lines.push(buf);
      resolve();
    });
    child.on('error', (err) => {
      stderr += String(err);
      clearTimeout(timer);
      resolve();
    });
  });
  writeFileSync(join(out, `${task.id}.jsonl`), lines.join('\n') + (stderr ? `\n// stderr\n${stderr}` : ''));

  const tools: Outcome['tools'] = [];
  let answer = '';
  let turns: number | undefined;
  let costUsd: number | undefined;
  let errored = '';
  for (const line of lines) {
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'assistant') for (const c of ev.message?.content ?? []) if (c.type === 'tool_use') tools.push({ name: String(c.name).replace(/^mcp__superkeep__/, ''), input: c.input ?? {} });
    if (ev.type === 'result') {
      answer = ev.result ?? '';
      turns = ev.num_turns;
      costUsd = ev.total_cost_usd;
      if (ev.is_error) errored = ev.subtype ?? 'error';
    }
  }
  const after = await viewsOf(JSON.parse(readFileSync(stateFile, 'utf8')));
  rmSync(dir, { recursive: true, force: true });

  const seconds = Math.round((Date.now() - started) / 1000);
  const base = { id: task.id, seconds, turns, costUsd, tools: tools.map((t) => t.name), answer };
  if (timedOut) return { ...base, pass: false, why: `timed out after ${opts.timeout}s` };
  if (!lines.length) return { ...base, pass: false, why: `no output: ${stderr.slice(0, 300)}` };
  if (errored) return { ...base, pass: false, why: `session ended with ${errored}` };
  const why = task.check({ before: before.views, after: after.views, labels: after.labels, answer, tools });
  return { ...base, pass: !why, ...(why ? { why } : {}) };
}

const only = opts.only?.split(',').map((s) => s.trim());
const tasks = only ? TASKS.filter((t) => only.includes(t.id)) : TASKS;
if (!tasks.length) throw new Error(`No task matches --only ${opts.only}`);
const claude = findClaude();
console.log(`Claude Code: ${claude}\nModel: ${opts.model}, ${tasks.length} tasks\n`);

const seed = await buildSeed();
const before = await viewsOf(seed);
const results: Result[] = [];
const queue = [...tasks];
await Promise.all(
  Array.from({ length: Math.max(1, Number(opts.concurrency)) }, async () => {
    for (let task = queue.shift(); task; task = queue.shift()) {
      const r = await runTask(claude, task, seed, before);
      results.push(r);
      console.log(`${r.pass ? '✓' : '✗'} ${r.id} (${r.seconds}s, ${r.turns ?? '?'} turns: ${r.tools.join(' ') || 'no tools'})${r.why ? `\n    ${r.why}` : ''}`);
    }
  }),
);

results.sort((a, b) => tasks.findIndex((t) => t.id === a.id) - tasks.findIndex((t) => t.id === b.id));
const passed = results.filter((r) => r.pass).length;
const cost = results.reduce((s, r) => s + (r.costUsd ?? 0), 0);
writeFileSync(join(out, 'results.json'), JSON.stringify({ model: opts.model, passed, total: results.length, results }, null, 2));
console.log(`\n${passed}/${results.length} passed (${Math.round((100 * passed) / results.length)}%), ~$${cost.toFixed(2)} at API prices. Details in ${out}`);
process.exitCode = passed === results.length ? 0 : 1;
