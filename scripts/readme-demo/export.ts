// The real export of the demo notes, for the README's export picture: the
// simulated Keep as the "add" session left it (run capture.ts first), exported
// to Markdown by the same code as `superkeep-mcp export`.
//
//   node --no-warnings scripts/readme-demo/export.ts
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy } from '../../src/safety/policy.ts';
import { exportNotes } from '../../src/services/export.ts';
import { KeepService } from '../../src/services/keep.ts';
import { FakeKeep } from '../../test/fake-keep/fake-keep.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const demo = join(root, 'build', 'readme-demo');
const folder = join(demo, 'export', 'SuperKeep export');
// Empty it rather than remove it: Windows will not remove a folder a shell is in.
mkdirSync(folder, { recursive: true });
for (const name of readdirSync(folder)) rmSync(join(folder, name), { recursive: true, force: true });

const fake = FakeKeep.fromJSON(JSON.parse(readFileSync(join(demo, 'add', 'state.json'), 'utf8')));
const svc = new KeepService({ email: 'test@example.com', engine: new SyncEngine(fake), policy: new Policy({ freshSeconds: 0 }) });
await svc.init();
await svc.refresh(true);
const r = await exportNotes(svc.exportSource({ all: true }), { folder, format: 'markdown', attachments: true, archived: true, trashed: false });
console.log(`${r.notes.total} notes: ${r.notes.written} written, ${r.notes.unchanged} unchanged.`);

const tree = (dir: string, pad = ''): void => {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    console.log(`${pad}${e.name}${e.isDirectory() ? '/' : ''}`);
    if (e.isDirectory()) tree(join(dir, e.name), pad + '  ');
  }
};
tree(folder);

// Run it again: only what changed is written.
const again = await exportNotes(svc.exportSource({ all: true }), { folder, format: 'markdown', attachments: true, archived: true, trashed: false });
console.log(`Again: ${again.notes.total} notes: ${again.notes.written} written, ${again.notes.unchanged} unchanged.`);
