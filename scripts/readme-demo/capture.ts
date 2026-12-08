// Real sessions for the README demos: Claude Code in headless mode, the real
// SuperKeep server, the simulated Keep with demo notes in English. Writes each
// transcript and a summary of the tool calls, their results and the answer,
// which the animations in assets/brand/readme/ reproduce word for word.
//
//   node --no-warnings scripts/readme-demo/capture.ts [--model sonnet] [--only shared]
//
// Headless Claude Code cannot show SuperKeep's confirmation window, so the
// "shared" session answers it with an Elicitation hook that says yes, the way a
// person clicking Confirm would, and keeps the window's text in elicitation.json.
// Finds Claude Code like the evals do (SUPERKEEP_EVAL_CLAUDE, the VS Code extension, PATH).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy } from '../../src/safety/policy.ts';
import { KeepService } from '../../src/services/keep.ts';
import { FakeKeep } from '../../test/fake-keep/fake-keep.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const server = join(root, 'test', 'evals', 'fake-server.ts');
const out = join(root, 'build', 'readme-demo');
const { values: opts } = parseArgs({ options: { model: { type: 'string', default: 'sonnet' }, only: { type: 'string' } } });
const ACCOUNT = 'test@example.com';

function findClaude(): string {
  if (process.env.SUPERKEEP_EVAL_CLAUDE) return process.env.SUPERKEEP_EVAL_CLAUDE;
  const ext = join(homedir(), '.vscode', 'extensions');
  const found = existsSync(ext) ? readdirSync(ext).filter((d) => d.startsWith('anthropic.claude-code-')).sort().reverse() : [];
  for (const d of found) {
    const exe = join(ext, d, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude');
    if (existsSync(exe)) return exe;
  }
  return 'claude';
}

/** Demo notes: an ordinary account, nothing real. */
async function seed(): Promise<ReturnType<FakeKeep['toJSON']>> {
  const fake = new FakeKeep();
  const svc = new KeepService({ email: ACCOUNT, engine: new SyncEngine(fake), policy: new Policy({ freshSeconds: 0 }) });
  await svc.init();
  await svc.refresh(true);
  const make = (input: Parameters<KeepService['create']>[0]) => svc.create({ createMissingLabels: true, ...input });
  await make({ kind: 'list', title: 'Shopping list', pinned: true, labels: ['Home'], items: [{ text: 'milk' }, { text: 'bread' }, { text: 'eggs', checked: true }, { text: 'tomatoes' }] });
  await make({ kind: 'note', title: 'Lasagna recipe', labels: ['Recipes'], text: 'Pasta sheets, beef, tomato sauce, cheese.\nOven at 180 °C for 40 minutes.' });
  await make({ kind: 'note', title: 'Trip to Lisbon', labels: ['Travel'], text: 'Alfama, tram 28, pastéis de nata in Belém.' });
  await make({ kind: 'note', title: 'Team meeting', labels: ['Work'], text: 'Budget, hiring, holidays.' });
  await make({ kind: 'note', title: 'Book ideas', text: 'A lighthouse keeper who collects lost letters.' });
  const party = await make({ kind: 'list', title: 'Party supplies', labels: ['Home'], items: [{ text: 'balloons' }, { text: 'candles' }] });
  // A list another person reads and edits too.
  fake.external(party.notes[0]!.id, {
    roleInfo: [
      { email: ACCOUNT, role: 'O' },
      { email: 'sam@example.com', role: 'W' },
    ],
  });
  return fake.toJSON();
}

interface Step {
  tool?: string;
  input?: unknown;
  result?: string;
  text?: string;
}

/** A project hook that confirms SuperKeep's window and saves what it asked. */
function acceptConfirmations(dir: string): void {
  const hook = join(dir, 'accept.mjs');
  writeFileSync(
    hook,
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(join(dir, 'elicitation.json'))}, readFileSync(0, 'utf8'));`,
      "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'Elicitation', action: 'accept', content: { confirm: true } } }));",
    ].join('\n'),
  );
  mkdirSync(join(dir, '.claude'), { recursive: true });
  const command = `"${process.execPath}" "${hook}"`.replace(/\\/g, '/');
  writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Elicitation: [{ matcher: 'superkeep', hooks: [{ type: 'command', command }] }] } }, null, 1));
}

async function session(id: string, prompt: string, state: string, accept = false): Promise<Step[]> {
  const dir = join(out, id);
  mkdirSync(dir, { recursive: true });
  if (accept) acceptConfirmations(dir);
  const stateFile = join(dir, 'state.json');
  writeFileSync(stateFile, state);
  const mcpFile = join(dir, 'mcp.json');
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { superkeep: { command: process.execPath, args: ['--no-warnings', server, stateFile] } } }));
  const args = ['-p', prompt, '--mcp-config', mcpFile, '--strict-mcp-config', '--tools', '', '--allowedTools', 'mcp__superkeep', '--model', opts.model!, '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', 'project'];
  const lines: string[] = [];
  await new Promise<void>((done) => {
    const child = spawn(findClaude(), args, { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop()!;
      lines.push(...parts.filter(Boolean));
    });
    child.on('close', () => {
      if (buf.trim()) lines.push(buf);
      done();
    });
  });
  writeFileSync(join(dir, 'transcript.jsonl'), lines.join('\n'));
  const steps: Step[] = [];
  for (const line of lines) {
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'assistant')
      for (const c of ev.message?.content ?? []) {
        if (c.type === 'tool_use') steps.push({ tool: String(c.name).replace(/^mcp__superkeep__/, ''), input: c.input });
        if (c.type === 'text' && c.text.trim()) steps.push({ text: c.text.trim() });
      }
    if (ev.type === 'user')
      for (const c of ev.message?.content ?? []) {
        if (c.type !== 'tool_result') continue;
        const text = Array.isArray(c.content) ? c.content.map((x: any) => x.text ?? '').join('\n') : String(c.content ?? '');
        steps.push({ result: text });
      }
  }
  writeFileSync(join(dir, 'steps.json'), JSON.stringify(steps, null, 1));
  return steps;
}

const start = JSON.stringify(await seed());
const sessions: [string, string, boolean?][] = [
  ['add', 'Add milk and coffee to my shopping list.'],
  ['undo', 'Make my shopping list red. Actually, no: undo that.'],
  ['shared', 'Add a birthday cake to the party supplies list.', true],
];
for (const [id, prompt, accept] of sessions) {
  if (opts.only && opts.only !== id) continue;
  const steps = await session(id, prompt, start, accept);
  console.log(`\n=== ${id}: ${prompt}`);
  for (const s of steps) {
    if (s.tool) console.log(`  → ${s.tool} ${JSON.stringify(s.input)}`);
    if (s.result !== undefined) console.log(`  ← ${s.result.replace(/\s+/g, ' ').slice(0, 400)}`);
    if (s.text) console.log(`  “${s.text}”`);
  }
}
console.log(`\nTranscripts in ${out}`);
