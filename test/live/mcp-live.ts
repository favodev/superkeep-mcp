// Live end-to-end check against a real (test) Google account, through the
// real server over stdio, as an MCP client launches it. Not part of `npm test`.
//
//   node --no-warnings test/live/mcp-live.ts [legacy|modern] [path/to/main.js]
//
// The optional path runs another build, e.g. an unpacked .mcpb bundle.
//
// Uses the default signed-in account. Creates three notes and one label,
// changes them, attaches an image and takes it off again, undoes, and leaves
// the notes in the trash. Exports to a temporary folder it deletes at the
// end. Prints only what it created itself and totals, never other notes.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { makePng } from '../helpers.ts';

const era = process.argv[2] === 'modern' ? 'modern' : 'legacy';
const client = new Client({ name: 'superkeep-live', version: '1.0.0' }, { versionNegotiation: { mode: era === 'modern' ? { pin: '2026-07-28' } : 'legacy' } });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ['--no-warnings', process.argv[3] ?? 'src/cli/main.ts'],
    env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string')),
    stderr: 'inherit',
  }),
);

let failures = 0;
const check = (ok: boolean, label: string, extra = '') => {
  if (!ok) failures++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? `: ${extra}` : ''}`);
};
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const started = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { type: string; text?: string }[]).find((c) => c.type === 'text')?.text ?? '';
  return { isError: !!r.isError, text, data: (r.structuredContent ?? {}) as Record<string, any>, ms: Date.now() - started };
};

const temp = await mkdtemp(join(tmpdir(), 'superkeep-live-'));
const stamp = new Date().toISOString().slice(0, 16);
const title = `SuperKeep live test ${stamp}`;
const label = 'superkeep-live';
try {
  const { tools } = await client.listTools();
  check(tools.length === 17 && tools.some((t) => t.name === 'keep_login'), `${era} era, ${tools.length} tools`);

  const o = await call('keep_overview', { refresh: true });
  check(!o.isError, `keep_overview (${o.ms} ms)`, JSON.stringify(o.data.totals));

  const c = await call('keep_create', { title, items: ['leche', 'pan', { text: 'integral', indent: true }, 'huevos'], labels: [label], create_missing_labels: true, idempotency_key: stamp });
  check(c.data.status === 'done' && !c.data.warnings, `keep_create (${c.ms} ms)`, c.data.warnings?.join(' ') ?? '');
  const id = c.data.notes?.[0]?.id as string;

  const s = await call('keep_search', { query: 'superkeep live', labels: [label] });
  check(s.data.results?.some((r: any) => r.id === id), `keep_search finds it (${s.ms} ms)`);

  const a = await call('keep_add_items', { note: id, items: ['café', 'Leche'] });
  check(JSON.stringify(a.data.details) === JSON.stringify({ added: ['café'], reopened: [], skipped: ['Leche'] }), `keep_add_items dedupe (${a.ms} ms)`);

  const u = await call('keep_update_items', { note: id, changes: [{ item: 'pan', checked: true }] });
  const checked = u.data.notes?.[0]?.items?.filter((i: any) => i.checked).map((i: any) => i.text);
  check(JSON.stringify(checked) === JSON.stringify(['pan', 'integral']), `keep_update_items checks the parent with its child (${u.ms} ms)`, String(checked));

  const wrong = await call('keep_update', { notes: [id], text: { mode: 'append', value: 'x' } });
  check(wrong.isError && wrong.text.startsWith('invalid'), 'keep_update text on a list is refused with guidance');

  const p = await call('keep_update', { notes: [id], color: 'teal', pinned: true });
  check(p.data.notes?.[0]?.color === 'teal' && p.data.notes?.[0]?.pinned === true, `keep_update color + pin (${p.ms} ms)`);

  const g = await call('keep_get', { notes: [title] });
  check(g.data.notes?.[0]?.items?.length === 5, 'keep_get by title', `${g.data.notes?.[0]?.items?.length} items`);

  const undo = await call('keep_undo');
  check(undo.data.notes?.[0]?.color === 'default' && undo.data.notes?.[0]?.pinned === false, `keep_undo (${undo.ms} ms)`);

  const r = await call('keep_remove_items', { note: id, checked: true });
  check(r.data.status === 'done' && r.data.notes?.[0]?.items?.length === 3, `keep_remove_items checked (${r.ms} ms)`);

  const other = await call('keep_create', { title: `${title} (destino)`, items: ['té'] });
  const otherId = other.data.notes?.[0]?.id as string;
  const mv = await call('keep_update_items', { note: id, changes: [{ item: 'café', to_list: otherId }] });
  const dest = mv.data.notes?.find((n: any) => n.id === otherId);
  check(!mv.isError && dest?.items?.some((i: any) => i.text === 'café'), `keep_update_items to_list (${mv.ms} ms)`, mv.isError ? mv.text : '');

  const note = await call('keep_create', { title: `${title} (texto)`, text: '- [x] hecho\npendiente' });
  const noteId = note.data.notes?.[0]?.id as string;
  const toList = await call('keep_update', { notes: [noteId], kind: 'list' });
  const items = toList.data.notes?.[0]?.items?.map((i: any) => `${i.checked ? 'x' : '-'}${i.text}`);
  check(toList.data.notes?.[0]?.kind === 'list' && JSON.stringify(items) === JSON.stringify(['xhecho', '-pendiente']) && !toList.data.warnings, `keep_update kind list (${toList.ms} ms)`, String(items));
  const toNote = await call('keep_update', { notes: [noteId], kind: 'note' });
  check(toNote.data.notes?.[0]?.kind === 'note' && toNote.data.notes?.[0]?.text === 'hecho\npendiente' && !toNote.data.warnings, `keep_update kind note (${toNote.ms} ms)`);
  const back = await call('keep_undo');
  check(back.data.notes?.[0]?.kind === 'list', 'keep_undo of a conversion');

  const image = join(temp, 'superkeep-live.png');
  await writeFile(image, makePng(120, 80));
  const img = await call('keep_attach_image', { note: noteId, path: image });
  check(img.data.status === 'done' && img.data.notes?.[0]?.attachments?.length === 1 && !img.data.warnings, `keep_attach_image (${img.ms} ms)`, img.isError ? img.text : (img.data.warnings?.join(' ') ?? ''));
  const unImg = await call('keep_undo');
  // A note without attachments has no attachments field.
  check(unImg.data.status === 'done' && !unImg.data.notes?.[0]?.attachments, `keep_undo of an image (${unImg.ms} ms)`);

  const v = await call('keep_versions', { note: id });
  check(!v.isError && Array.isArray(v.data.versions), `keep_versions (${v.ms} ms)`, v.isError ? v.text : `${v.data.versions.length} versions`);
  if (v.data.versions?.length) {
    const one = await call('keep_versions', { note: id, revision: v.data.versions[0].revision });
    check(!one.isError && one.data.kind === 'list' && Array.isArray(one.data.items), `keep_versions reads a version (${one.ms} ms)`, one.isError ? one.text : `${one.data.items.length} items`);
  }
  // Older versions, page by page, with the cursor Keep hands out.
  const v1 = await call('keep_versions', { note: id, limit: 1 });
  if (v1.data.next_cursor) {
    const v2 = await call('keep_versions', { note: id, limit: 1, cursor: v1.data.next_cursor });
    check(!v2.isError && v2.data.versions?.length === 1 && v2.data.versions[0].revision !== v1.data.versions[0].revision, `keep_versions next page (${v2.ms} ms)`, v2.isError ? v2.text : '');
  } else check(!v1.isError, 'keep_versions with one version has no next page', v1.isError ? v1.text : '');

  const folder = join(temp, 'export');
  const exArgs = { folder, attachments: false, include_archived: false };
  const ask = await call('keep_export', exArgs);
  check(ask.data.status === 'confirmation_required' && !!ask.data.confirm_token, 'keep_export asks before writing to a new folder');
  const ex = await call('keep_export', { ...exArgs, confirm_token: ask.data.confirm_token });
  check(!ex.isError && ex.data.notes?.written === ex.data.notes?.total && ex.data.notes.total > 0, `keep_export (${ex.ms} ms)`, ex.isError ? ex.text : `${ex.data.notes.total} notes`);
  const ex2 = await call('keep_export', exArgs);
  check(!ex2.isError && ex2.data.status === 'done' && ex2.data.notes?.written === 0, `keep_export again asks nothing and writes nothing new (${ex2.ms} ms)`);

  const t = await call('keep_update', { notes: [id, otherId, noteId], trashed: true });
  check(t.data.notes?.every((n: any) => n.trashed === true), 'keep_update trashed');

  const d1 = await call('keep_delete_label', { name: label });
  check(d1.data.status === 'confirmation_required' && !!d1.data.confirm_token, 'keep_delete_label asks first');
  const d2 = await call('keep_delete_label', { name: label, confirm_token: d1.data.confirm_token });
  check(d2.data.status === 'done', 'keep_delete_label with the token');
  // Undo brings the label back, and back onto the note that had it.
  const d3 = await call('keep_undo');
  const relabelled = await call('keep_get', { notes: [id] });
  check(d3.data.status === 'done' && relabelled.data.notes?.[0]?.labels?.includes(label), 'keep_undo of a label deletion gives the label back to its note', String(relabelled.data.notes?.[0]?.labels));
  const d4 = await call('keep_delete_label', { name: label });
  const d5 = await call('keep_delete_label', { name: label, confirm_token: d4.data.confirm_token });
  check(d5.data.status === 'done', 'keep_delete_label again, to leave no label behind');

  const h = await call('keep_history', { limit: 20 });
  check(h.data.entries?.length >= 10, 'keep_history', `${h.data.entries?.length} entries`);
} catch (err) {
  check(false, 'unexpected', (err as Error).message);
} finally {
  await client.close();
  await rm(temp, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failed` : '\nAll live checks passed.');
process.exitCode = failures ? 1 : 0;
