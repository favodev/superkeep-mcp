import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy, type PolicyOptions } from '../../src/safety/policy.ts';
import { UserError } from '../../src/services/errors.ts';
import { KeepService } from '../../src/services/keep.ts';
import { newKey } from '../../src/store/crypto.ts';
import { Journal } from '../../src/store/journal.ts';
import { FakeKeep } from '../fake-keep/fake-keep.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'superkeep-svc-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function setup(policy: Partial<PolicyOptions> = {}) {
  const fake = new FakeKeep();
  const engine = new SyncEngine(fake);
  const svc = new KeepService({
    email: 'me@example.com',
    engine,
    policy: new Policy({ freshSeconds: 0, ...policy }),
    journal: new Journal(dir, 'me@example.com', newKey()),
  });
  await svc.init();
  await svc.refresh(true);
  return { fake, svc };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof UserError) return err.code;
    throw err;
  }
};

describe('KeepService writes', () => {
  it('creates a list with indented and checked items, then finds it without accents', async () => {
    const { svc } = await setup();
    const r = await svc.create({
      kind: 'list',
      title: 'Compras de la semana',
      items: [{ text: 'leche' }, { text: 'pan' }, { text: 'integral', indent: true }, { text: 'huevos', checked: true }],
    });
    expect(r.warnings).toEqual([]);
    const list = r.notes[0]!;
    expect(list.items.map((i) => `${i.indent}${i.checked ? 'x' : '-'}${i.text}`)).toEqual(['0-leche', '0-pan', '1-integral', '0xhuevos']);
    await svc.refresh(true);
    expect(svc.search({ query: 'compras semana' }).map((v) => v.id)).toEqual([list.id]);
  });

  it('keeps a change made on another device when editing other fields', async () => {
    const { fake, svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'Original', text: 'body' });
    fake.external(notes[0]!.id, { title: 'Renamed on the phone' });
    const r = await svc.update([notes[0]!.id], { color: 'red' });
    expect(r.notes[0]!.title).toBe('Renamed on the phone');
    expect(r.notes[0]!.color).toBe('RED');
  });

  it('appends to the newest text, and guards replace until the note is read', async () => {
    const { fake, svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'Diario', text: 'línea 1' });
    const body = [...fake.store.values()].find((s) => s.node.parentId === notes[0]!.id)!.node;
    fake.external(body.id, { text: 'línea 1\nlínea del teléfono' });
    const r = await svc.update([notes[0]!.id], { text: { mode: 'append', value: 'línea 2' } });
    expect(r.notes[0]!.text).toBe('línea 1\nlínea del teléfono\nlínea 2');

    fake.external(body.id, { text: 'otra cosa' });
    expect(await code(svc.update([notes[0]!.id], { text: { mode: 'replace', value: 'nuevo' } }))).toBe('conflict');
    await svc.refresh(true);
    svc.markSeen([svc.resolve(notes[0]!.id)]);
    const ok = await svc.update([notes[0]!.id], { text: { mode: 'replace', value: 'nuevo' } });
    expect(ok.notes[0]!.text).toBe('nuevo');
  });

  it('edits with find/replace and refuses ambiguous matches', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'T', text: 'a b a' });
    expect(await code(svc.update([notes[0]!.id], { text: { mode: 'edit', find: 'a', replace: 'x' } }))).toBe('ambiguous');
    const r = await svc.update([notes[0]!.id], { text: { mode: 'edit', find: 'b', replace: 'B' } });
    expect(r.notes[0]!.text).toBe('a B a');
  });

  it('adds items with dedupe: skips open duplicates and reopens checked ones', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'list', title: 'Súper', items: [{ text: 'Leche' }, { text: 'pan', checked: true }] });
    const r = await svc.addItems(notes[0]!.id, [{ text: 'leche' }, { text: 'Pan' }, { text: 'café' }]);
    expect(r.details).toEqual({ added: ['café'], reopened: ['Pan'], skipped: ['leche'] });
    expect(r.notes[0]!.items.map((i) => `${i.checked ? 'x' : '-'}${i.text}`)).toEqual(['-Leche', '-pan', '-café']);
  });

  it('places items after an item and after its indented children', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a' }, { text: 'a1', indent: true }, { text: 'b' }] });
    const r = await svc.addItems(notes[0]!.id, [{ text: 'a2', indent: true }, { text: 'between' }], { placement: { after: 'a' } });
    expect(r.notes[0]!.items.map((i) => `${i.indent}${i.text}`)).toEqual(['0a', '1a1', '1a2', '0between', '0b']);
  });

  it('checks a parent together with its children (Keep rule) and unchecks the parent with a child', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'list', title: 'L', items: [{ text: 'p' }, { text: 'c1', indent: true }, { text: 'c2', indent: true }] });
    let r = await svc.updateItems(notes[0]!.id, [{ item: 'p', checked: true }]);
    expect(r.warnings).toEqual([]);
    expect(r.notes[0]!.items.every((i) => i.checked)).toBe(true);
    r = await svc.updateItems(notes[0]!.id, [{ item: 'c1', checked: false }]);
    expect(r.notes[0]!.items.map((i) => i.checked)).toEqual([false, false, true]);
  });

  it('indents, refuses to indent the first item, and moves items', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] });
    expect(await code(svc.updateItems(notes[0]!.id, [{ item: 'a', indent: 'indent' }]))).toBe('invalid');
    let r = await svc.updateItems(notes[0]!.id, [{ item: 'b', indent: 'indent' }]);
    expect(r.notes[0]!.items.map((i) => `${i.indent}${i.text}`)).toEqual(['0a', '1b', '0c']);
    r = await svc.updateItems(notes[0]!.id, [{ item: 'c', move: 'top' }]);
    expect(r.notes[0]!.items.map((i) => i.text)).toEqual(['c', 'a', 'b']);
  });

  it('asks for confirmation above the threshold, then removes', async () => {
    const { svc } = await setup({ confirm: { notes: 10, itemsRemoved: 2, itemsChecked: 25 } });
    const { notes } = await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a', checked: true }, { text: 'b', checked: true }, { text: 'c', checked: true }, { text: 'd' }] });
    expect(await code(svc.removeItems(notes[0]!.id, { checked: true }))).toBe('confirm_required');
    const r = await svc.removeItems(notes[0]!.id, { checked: true }, { confirmed: true });
    expect(r.notes[0]!.items.map((i) => i.text)).toEqual(['d']);
  });

  it('creates labels on demand, renames and merges them', async () => {
    const { svc } = await setup();
    expect(await code(svc.create({ kind: 'note', title: 'x', labels: ['Trabajo'] }))).toBe('not_found');
    const { notes } = await svc.create({ kind: 'note', title: 'x', labels: ['Trabajo'], createMissingLabels: true });
    expect(notes[0]!.labels).toEqual(['Trabajo']);
    await svc.manageLabels({ create: ['Oficina'], rename: [{ from: 'trabajo', to: 'Trabajo 2026' }] });
    expect(svc.labels().map((l) => l.name)).toEqual(['Oficina', 'Trabajo 2026']);
    expect(await code(svc.deleteLabel('Trabajo 2026', { mergeInto: 'Oficina' }))).toBe('confirm_required');
    const r = await svc.deleteLabel('Trabajo 2026', { mergeInto: 'Oficina', confirmed: true });
    expect(r.notes[0]!.labels).toEqual(['Oficina']);
    expect(svc.labels().map((l) => l.name)).toEqual(['Oficina']);
  });

  it('undoes an update, and re-creates removed items', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'list', title: 'Antes', items: [{ text: 'a' }, { text: 'b' }] });
    await svc.update([notes[0]!.id], { title: 'Después', pinned: true });
    let r = await svc.undo();
    expect(r.notes[0]!.title).toBe('Antes');
    expect(r.notes[0]!.pinned).toBe(false);
    await svc.removeItems(notes[0]!.id, { items: ['a'] });
    r = await svc.undo();
    expect(r.notes[0]!.items.map((i) => i.text)).toEqual(['a', 'b']);
    const history = await svc.history();
    expect(history[0]!.tool).toBe('keep_undo');
    expect(history.find((h) => h.tool === 'keep_remove_items')!.undone).toBe(true);
  });

  it('undoes the change before when undoing twice, instead of redoing the first', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'Nota', text: 'x' });
    const id = notes[0]!.id;
    await svc.update([id], { color: 'red' });
    await svc.update([id], { pinned: true });
    expect((await svc.undo()).notes[0]).toMatchObject({ color: 'RED', pinned: false });
    expect((await svc.undo()).notes[0]).toMatchObject({ color: 'DEFAULT', pinned: false });
    const history = await svc.history();
    expect(history.slice(0, 2).map((h) => [h.tool, !!h.undoOf])).toEqual([
      ['keep_undo', true],
      ['keep_undo', true],
    ]);
    expect(history.filter((h) => h.tool === 'keep_update').every((h) => h.undone)).toBe(true);
  });

  it('undoes a creation by moving the note to the trash', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'Oops', text: 'x' });
    await svc.undo();
    await svc.refresh(true);
    expect(svc.resolve(notes[0]!.id).trashed).toBe(true);
  });

  it('converts a text note to a checklist (reading [x] markers) and back, keeping the id', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'Compras', text: '- [x] leche\npan\n\n☐ huevos', labels: ['casa'], createMissingLabels: true });
    const id = notes[0]!.id;
    let r = await svc.update([id], { kind: 'list' });
    expect(r.warnings).toEqual([]);
    expect(r.notes[0]!.id).toBe(id);
    expect(r.notes[0]!.kind).toBe('list');
    expect(r.notes[0]!.labels).toEqual(['casa']);
    expect(r.notes[0]!.items.map((i) => `${i.checked ? 'x' : '-'}${i.text}`)).toEqual(['xleche', '-pan', '-huevos']);
    r = await svc.update([id], { kind: 'note' });
    expect(r.notes[0]!.kind).toBe('note');
    expect(r.notes[0]!.text).toBe('leche\npan\nhuevos');
  });

  it('undoes a conversion', async () => {
    const { svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'T', text: 'a\nb' });
    await svc.update([notes[0]!.id], { kind: 'list' });
    const r = await svc.undo();
    expect(r.notes[0]!.kind).toBe('note');
    expect(r.notes[0]!.text).toBe('a\nb');
  });

  it('moves items with their nested items to another checklist, and undo brings them back nested', async () => {
    const { svc } = await setup();
    const from = (await svc.create({ kind: 'list', title: 'Pendientes', items: [{ text: 'pan' }, { text: 'integral', indent: true }, { text: 'leche' }] })).notes[0]!;
    const to = (await svc.create({ kind: 'list', title: 'Súper', items: [{ text: 'café' }, { text: 'té' }] })).notes[0]!;
    const r = await svc.updateItems(from.id, [{ item: 'pan', toList: to.id, move: { after: 'café' } }]);
    expect(r.warnings).toEqual([]);
    expect(r.summary).toContain('moved 2 items to "Súper"');
    const [src, dst] = r.notes;
    expect(src!.items.map((i) => i.text)).toEqual(['leche']);
    expect(dst!.items.map((i) => `${i.indent}${i.text}`)).toEqual(['0café', '0pan', '1integral', '0té']);
    const u = await svc.undo();
    expect(u.notes.find((n) => n.id === from.id)!.items.map((i) => `${i.indent}${i.text}`)).toEqual(['0pan', '1integral', '0leche']);
    expect(u.notes.find((n) => n.id === to.id)!.items.map((i) => i.text)).toEqual(['café', 'té']);
  });

  it('refuses to move items to a text note or to the same list', async () => {
    const { svc } = await setup();
    const list = (await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a' }] })).notes[0]!;
    const note = (await svc.create({ kind: 'note', title: 'N', text: 'x' })).notes[0]!;
    expect(await code(svc.updateItems(list.id, [{ item: 'a', toList: note.id }]))).toBe('invalid');
    expect(await code(svc.updateItems(list.id, [{ item: 'a', toList: list.id }]))).toBe('invalid');
  });

  it('returns the same note for a repeated idempotency key', async () => {
    const { fake, svc } = await setup();
    const a = await svc.create({ kind: 'note', title: 'once', idempotencyKey: 'k1' });
    const b = await svc.create({ kind: 'note', title: 'once', idempotencyKey: 'k1' });
    expect(b.notes[0]!.id).toBe(a.notes[0]!.id);
    expect(fake.topLevel().length).toBe(1);
  });
});

describe('KeepService policy', () => {
  it('hides notes with a hidden label everywhere', async () => {
    const { svc } = await setup({ hideLabels: ['privado'] });
    await svc.create({ kind: 'note', title: 'Secreto', labels: ['privado'], createMissingLabels: true });
    await svc.create({ kind: 'note', title: 'Público' });
    await svc.refresh(true);
    expect(svc.visible().map((v) => v.title)).toEqual(['Público']);
    expect(svc.search({ query: 'secreto' })).toEqual([]);
    expect(await code(Promise.resolve().then(() => svc.resolve('Secreto')))).toBe('not_found');
    // The label itself is not listed either: with none of its notes counted it would look unused.
    expect(svc.labels()).toEqual([]);
    expect(svc.overview().labels).toEqual([]);
    const wrong = await svc.create({ kind: 'note', title: 'x', labels: ['Casa'] }).catch((e) => e);
    expect(wrong.data).toEqual({ existingLabels: [] });
  });

  it('refuses to change protected notes and runs read-only', async () => {
    const { svc } = await setup({ protectLabels: ['importante'] });
    const { notes } = await svc.create({ kind: 'note', title: 'Clave', labels: ['importante'], createMissingLabels: true });
    expect(await code(svc.update([notes[0]!.id], { pinned: true }))).toBe('protected');
    expect(await code(svc.deleteLabel('importante', { confirmed: true }))).toBe('protected');

    const ro = await setup({ readOnly: true });
    expect(await code(ro.svc.create({ kind: 'note', title: 'x' }))).toBe('read_only');
  });

  it('with a scope label, writes only to labelled notes or notes it created', async () => {
    const { fake, svc } = await setup({ scopeLabel: 'agente' });
    fake.seed({ id: 'n1', type: 'NOTE', parentId: 'root', title: 'Ajena', sortValue: '1', timestamps: {} });
    await svc.refresh(true);
    expect(await code(svc.update(['n1'], { pinned: true }))).toBe('protected');
    const { notes } = await svc.create({ kind: 'note', title: 'Mía' });
    expect(await code(svc.update([notes[0]!.id], { pinned: true }))).toBe('ok');
  });
});
