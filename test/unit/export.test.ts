import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy } from '../../src/safety/policy.ts';
import { UserError } from '../../src/services/errors.ts';
import { expandHome, exportNotes, holdsExport, isNetworkPath, MANIFEST, safeName, type ExportOptions } from '../../src/services/export.ts';
import { KeepService } from '../../src/services/keep.ts';
import { obsidianTag } from '../../src/services/markdown.ts';
import { newKey } from '../../src/store/crypto.ts';
import { Journal } from '../../src/store/journal.ts';
import { FakeKeep, FakeMedia } from '../fake-keep/fake-keep.ts';
import { makePng } from '../helpers.ts';

let dir: string;
let out: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'superkeep-export-'));
  out = join(dir, 'export');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function setup() {
  const fake = new FakeKeep();
  const media = new FakeMedia(fake);
  const svc = new KeepService({
    email: 'me@example.com',
    engine: new SyncEngine(fake),
    policy: new Policy({ freshSeconds: 0 }),
    media,
    journal: new Journal(join(dir, 'journal'), 'me@example.com', newKey()),
  });
  await svc.init();
  await svc.refresh(true);
  return { fake, media, svc };
}

const options = (more: Partial<ExportOptions> = {}): ExportOptions => ({ folder: out, format: 'markdown', attachments: true, archived: true, trashed: false, ...more });

/** Every file under a folder, as forward-slash paths, sorted. */
async function files(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(root.length + 1).split('\\').join('/'))
    .sort();
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof UserError) return `${err.code}: ${err.message}`;
    throw err;
  }
};

describe('safeName', () => {
  it('makes a file name every system accepts', () => {
    expect(safeName('Ideas / proyecto: v2?', 'x')).toBe('Ideas proyecto v2');
    expect(safeName('  trailing dots... ', 'x')).toBe('trailing dots');
    expect(safeName('CON', 'Untitled 1')).toBe('Untitled 1');
    expect(safeName('', 'Untitled 1')).toBe('Untitled 1');
    expect(safeName('a'.repeat(200), 'x')).toHaveLength(80);
  });

  it('reads ~ as the home folder, as shells do', () => {
    const home = join(dir, 'home');
    expect(expandHome('~', home)).toBe(home);
    expect(expandHome('~/Vault', home)).toBe(join(home, 'Vault'));
    expect(expandHome(String.raw`~\Vault`, home)).toBe(join(home, 'Vault'));
    expect(expandHome('~other/x', home)).toBe('~other/x');
    expect(expandHome(join(dir, 'x'), home)).toBe(join(dir, 'x'));
  });

  it('makes Obsidian tags without spaces or punctuation', () => {
    expect(obsidianTag('Recetas de la abuela')).toBe('Recetas-de-la-abuela');
    expect(obsidianTag('Trabajo/2026 (Q4)!')).toBe('Trabajo/2026-Q4');
  });
});

describe('exportNotes', () => {
  it('writes one Markdown file per note, archived ones in Archive/, and skips the trash', async () => {
    const { svc } = await setup();
    await svc.create({ kind: 'list', title: 'Compras', items: [{ text: 'leche' }, { text: 'pan', checked: true }], labels: ['Casa'], createMissingLabels: true });
    await svc.create({ kind: 'note', title: 'Ideas / proyecto', text: 'Primera idea' });
    await svc.create({ kind: 'note', title: 'Viejo', text: 'archivado', archived: true });
    const gone = await svc.create({ kind: 'note', title: 'Basura', text: 'x' });
    await svc.update([gone.notes[0]!.id], { trashed: true });

    const r = await exportNotes(svc.exportSource(), options());
    expect(r.notes).toEqual({ written: 3, unchanged: 0, removed: 0, total: 3 });
    expect(await files(out)).toEqual([MANIFEST, 'Archive/Viejo.md', 'Compras.md', 'Ideas proyecto.md']);
    const compras = await readFile(join(out, 'Compras.md'), 'utf8');
    expect(compras).toMatch(/^---\nid: .+\nlabels: \["Casa"\]\n/);
    expect(compras).toContain('# Compras\n\n- [ ] leche\n- [x] pan\n');
  });

  it('writes only what changed on the next run, renames with the title and moves notes that left aside', async () => {
    const { svc } = await setup();
    const a = (await svc.create({ kind: 'note', title: 'Uno', text: 'a' })).notes[0]!;
    const b = (await svc.create({ kind: 'note', title: 'Dos', text: 'b' })).notes[0]!;
    await svc.create({ kind: 'note', title: 'Tres', text: 'c' });
    await exportNotes(svc.exportSource(), options());

    expect((await exportNotes(svc.exportSource(), options())).notes).toEqual({ written: 0, unchanged: 3, removed: 0, total: 3 });

    await svc.update([a.id], { title: 'Uno renombrada' });
    await svc.update([b.id], { trashed: true });
    const r = await exportNotes(svc.exportSource(), options());
    expect(r.notes).toEqual({ written: 1, unchanged: 1, removed: 1, total: 2 });
    expect(await files(out)).toEqual([MANIFEST, 'Tres.md', 'Uno renombrada.md', '_removed/Dos.md']);
  });

  it('gives notes with the same title their own files, and keeps them on later runs', async () => {
    const { svc } = await setup();
    await svc.create({ kind: 'note', title: 'Lista', text: 'primera' });
    await svc.create({ kind: 'note', title: 'lista', text: 'segunda' });
    await svc.create({ kind: 'note', title: '', text: 'sin título' });
    await exportNotes(svc.exportSource(), options());
    const first = await files(out);
    expect(first.filter((f) => /^lista( \(2\))?\.md$/i.test(f))).toHaveLength(2);
    expect(first.some((f) => /^Untitled \w{6}\.md$/.test(f))).toBe(true);
    await exportNotes(svc.exportSource(), options());
    expect(await files(out)).toEqual(first);
  });

  it('saves attachments and links them, in Markdown and as Obsidian embeds with tags', async () => {
    const { svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Pizarra', text: 'foto', labels: ['Reuniones de equipo'], createMissingLabels: true })).notes[0]!;
    const png = makePng(20, 10);
    await svc.attachImage(note.id, { bytes: png, mimetype: 'image/png', width: 20, height: 10 });

    const md = await exportNotes(svc.exportSource(), options());
    expect(md.attachments).toEqual({ downloaded: 1, failed: 0, pending: 0 });
    const [image] = (await files(out)).filter((f) => f.startsWith('attachments/'));
    expect(image).toMatch(/^attachments\/Pizarra \w{6}\.png$/);
    expect((await readFile(join(out, image!))).equals(png)).toBe(true);
    expect(await readFile(join(out, 'Pizarra.md'), 'utf8')).toContain(`![image](<${image}>)`);

    const vault = join(dir, 'vault');
    await exportNotes(svc.exportSource(), options({ folder: vault, format: 'obsidian' }));
    const obsidian = await readFile(join(vault, 'Pizarra.md'), 'utf8');
    expect(obsidian).toContain('tags: ["Reuniones-de-equipo"]');
    expect(obsidian).toMatch(/!\[\[attachments\/Pizarra \w{6}\.png\]\]/);
  });

  it('leaves attachments for the next run when the time budget runs out', async () => {
    const { svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Fotos', text: '' })).notes[0]!;
    await svc.attachImage(note.id, { bytes: makePng(), mimetype: 'image/png', width: 64, height: 48 });
    let t = 0;
    const slow = await exportNotes(svc.exportSource(), options({ attachmentBudgetMs: 10, now: () => (t += 100) }));
    expect(slow.attachments).toEqual({ downloaded: 0, failed: 0, pending: 1 });
    const next = await exportNotes(svc.exportSource(), options());
    expect(next.attachments).toEqual({ downloaded: 1, failed: 0, pending: 0 });
    expect(next.notes.written).toBe(1);
  });

  it('reports an attachment it cannot download and goes on', async () => {
    const { svc, media } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Rota', text: 'x' })).notes[0]!;
    await svc.attachImage(note.id, { bytes: makePng(), mimetype: 'image/png', width: 64, height: 48 });
    media.files.clear();
    const r = await exportNotes(svc.exportSource(), options());
    expect(r.attachments).toEqual({ downloaded: 0, failed: 1, pending: 0 });
    expect(r.failures[0]).toMatch(/^Rota: an attachment could not be downloaded/);
    expect(r.notes.written).toBe(1);
  });

  it('writes JSON with enough to rebuild each note', async () => {
    const { svc } = await setup();
    await svc.create({ kind: 'list', title: 'Tareas', items: [{ text: 'una' }, { text: 'dos', indent: true }] });
    await exportNotes(svc.exportSource(), options({ format: 'json' }));
    const data = JSON.parse(await readFile(join(out, 'Tareas.json'), 'utf8'));
    expect(data.note).toMatchObject({ title: 'Tareas', kind: 'list' });
    expect(data.raw.note.type).toBe('LIST');
    expect(data.raw.children.filter((c: { type: string }) => c.type === 'LIST_ITEM')).toHaveLength(2);
  });

  it('names attachments in JSON by their path inside the folder, so it can be moved', async () => {
    const { svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Foto', text: 'x', archived: true })).notes[0]!;
    await svc.attachImage(note.id, { bytes: makePng(), mimetype: 'image/png', width: 64, height: 48 });
    await exportNotes(svc.exportSource(), options({ format: 'json' }));
    const data = JSON.parse(await readFile(join(out, 'Archive', 'Foto.json'), 'utf8'));
    expect(data.note.attachments[0].file).toMatch(/^attachments\/Foto \S+\.png$/);
    expect(await files(out)).toContain(data.note.attachments[0].file);
  });

  it('keeps the old copy of every changed file in a backup', async () => {
    const { svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Diario', text: 'lunes' })).notes[0]!;
    let clock = Date.parse('2026-12-05T10:00:00Z');
    await exportNotes(svc.exportSource(), options({ format: 'json', keepHistory: true, now: () => clock }));
    await svc.update([note.id], { text: { mode: 'append', value: 'martes' } });
    clock += 86_400_000;
    await exportNotes(svc.exportSource(), options({ format: 'json', keepHistory: true, now: () => clock }));
    const old = JSON.parse(await readFile(join(out, '_history', '2026-12-06T10-00-00Z', 'Diario.json'), 'utf8'));
    expect(old.note.text).toBe('lunes');
    expect(JSON.parse(await readFile(join(out, 'Diario.json'), 'utf8')).note.text).toBe('lunes\nmartes');
  });

  it('never writes into a folder that holds other files, another account or another format', async () => {
    const { svc } = await setup();
    await svc.create({ kind: 'note', title: 'Nota', text: 'x' });
    expect(await code(exportNotes(svc.exportSource(), options({ folder: 'relative/folder' })))).toMatch(/^invalid: Give the full path/);

    const mine = join(dir, 'mine');
    await mkdir(mine);
    await writeFile(join(mine, 'tesis.docx'), 'important');
    expect(await code(exportNotes(svc.exportSource(), options({ folder: mine })))).toMatch(/^invalid: .*already has other files/);
    expect(await readFile(join(mine, 'tesis.docx'), 'utf8')).toBe('important');

    await exportNotes(svc.exportSource(), options());
    expect(await code(exportNotes(svc.exportSource(), options({ format: 'json' })))).toMatch(/^invalid: .*holds an export in markdown format/);
    expect(await code(exportNotes({ ...svc.exportSource(), account: 'other@example.com' }, options()))).toMatch(/^invalid: .*another account/);
    await writeFile(join(out, MANIFEST), '{ broken');
    expect(await code(exportNotes(svc.exportSource(), options()))).toMatch(/^invalid: .*damaged/);
  });

  it('knows a folder that already holds this account\'s export, and a path on another computer', async () => {
    const { svc } = await setup();
    await svc.create({ kind: 'note', title: 'Nota', text: 'x' });
    expect(await holdsExport(out, 'me@example.com')).toBe(false);
    await exportNotes(svc.exportSource(), options());
    expect(await holdsExport(out, 'Me@Example.com')).toBe(true);
    expect(await holdsExport(out, 'other@example.com')).toBe(false);
    expect(await holdsExport(dir, 'me@example.com')).toBe(false);

    for (const path of ['\\\\server\\share\\Keep', '//server/share/Keep', ' \\\\10.0.0.5\\c$', '\\\\?\\UNC\\server\\share']) expect(isNetworkPath(path)).toBe(true);
    for (const path of ['C:\\Users\\me\\Keep', '/home/me/Keep', '~/Keep', '\\\\?\\C:\\Users\\me\\Keep']) expect(isNetworkPath(path)).toBe(false);
  });

  it('never touches a file outside the folder, whatever the manifest says', async () => {
    const { svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Nota', text: 'x' })).notes[0]!;
    await exportNotes(svc.exportSource(), options());
    const victim = join(dir, 'important.txt');
    await writeFile(victim, 'keep me');
    const manifest = JSON.parse(await readFile(join(out, MANIFEST), 'utf8'));
    for (const evil of ['../important.txt', victim, 'a//b.md', String.raw`..\important.txt`]) {
      manifest.notes[note.id].file = evil;
      await writeFile(join(out, MANIFEST), JSON.stringify(manifest));
      expect(await code(exportNotes(svc.exportSource(), options())), evil).toMatch(/^invalid: .*damaged/);
    }
    expect(await readFile(victim, 'utf8')).toBe('keep me');
  });
});
