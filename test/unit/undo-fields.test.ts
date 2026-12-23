import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PolicyOptions } from '../../src/safety/policy.ts';
import type { JournalEntry } from '../../src/store/journal.ts';
import { FakeKeep } from '../fake-keep/fake-keep.ts';
import { code, openFake, shape } from '../open-fake.ts';

let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'superkeep-undo-fields-'))));
afterEach(async () => rm(dir, { recursive: true, force: true }));

const setup = (policy: Partial<PolicyOptions> = {}, fake = new FakeKeep()) => openFake(dir, policy, fake);

const bodyOf = (fake: FakeKeep, id: string) => [...fake.store.values()].find((s) => s.node.parentId === id && !s.tombstone)!.node;
const trashedNow = (fake: FakeKeep, id: string) => ({ timestamps: { ...fake.get(id)!.timestamps, trashed: '2026-12-08T10:00:00.000Z' } });

describe('undo of a field that was empty before', () => {
  it('takes a first label off again', async () => {
    const { svc } = await setup();
    await svc.manageLabels({ create: ['Casa'] });
    const n = (await svc.create({ kind: 'note', title: 'A', text: 'x' })).notes[0]!;
    await svc.update([n.id], { labels: { add: ['Casa'] } });
    await svc.undo();
    expect(svc.resolve(n.id).labels).toEqual([]);
    expect(svc.labels().map((l) => l.name)).toEqual(['Casa']);
  });

  it('un-indents an item, and indents it again under the same one', async () => {
    const { svc } = await setup();
    const n = (await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a' }, { text: 'b' }] })).notes[0]!;
    await svc.updateItems(n.id, [{ item: 'b', indent: 'indent' }]);
    await svc.undo();
    expect(shape(svc.resolve(n.id))).toEqual(['a', 'b']);
    await svc.updateItems(n.id, [{ item: 'b', indent: 'indent' }]);
    await svc.updateItems(n.id, [{ item: 'b', indent: 'unindent' }]);
    await svc.undo();
    expect(shape(svc.resolve(n.id))).toEqual(['a', '>b']);
  });

  it('removes a title from a note that had none', async () => {
    const { svc } = await setup();
    const n = (await svc.create({ kind: 'note', text: 'x' })).notes[0]!;
    await svc.update([n.id], { title: 'T' });
    await svc.undo();
    expect(svc.resolve(n.id).title).toBe('');
  });
});

describe('undo and what was done since', () => {
  it('leaves fields the change did not touch as they are now', async () => {
    const { fake, svc } = await setup();
    await svc.manageLabels({ create: ['Casa', 'Viajes'] });
    const n = (await svc.create({ kind: 'note', title: 'Old', text: 'x', labels: ['Casa'] })).notes[0]!;
    await svc.update([n.id], { color: 'red', labels: { remove: ['Casa'] } });
    const viajes = svc.labels().find((l) => l.name === 'Viajes')!.id;
    fake.external(n.id, { title: 'Renamed on the phone', isPinned: true, labelIds: [{ labelId: viajes }], ...trashedNow(fake, n.id) });
    await svc.undo();
    const v = svc.views.get(n.id)!;
    expect([v.title, v.pinned, v.color, v.labels.sort(), v.trashed]).toEqual(['Renamed on the phone', true, 'DEFAULT', ['Casa', 'Viajes'], true]);
  });

  it('asks before losing text written since on another device, and shows both', async () => {
    const { fake, svc } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'D', text: 'uno' })).notes[0]!;
    await svc.update([n.id], { text: { mode: 'append', value: 'dos' } });
    fake.external(bodyOf(fake, n.id).id, { text: 'uno\ndos\nescrito en el teléfono' });
    const err = await svc.undo().catch((e) => e);
    expect(err.message).toContain('"D" was edited after this change');
    expect(err.data.preview.replaces).toEqual([{ now: 'uno\ndos\nescrito en el teléfono', back: 'uno' }]);
    await svc.undo(undefined, { confirmed: true });
    expect(svc.resolve(n.id).text).toBe('uno');
  });

  it('asks before losing items added since to a note it converted', async () => {
    const { fake, svc } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'D', text: 'uno\ndos' })).notes[0]!;
    await svc.update([n.id], { kind: 'list' });
    fake.seed({ id: 'phone', type: 'LIST_ITEM', parentId: n.id, text: 'tres', sortValue: '1', timestamps: {} });
    expect(await code(svc.undo())).toBe('confirm_required');
    await svc.undo(undefined, { confirmed: true });
    expect(svc.resolve(n.id)).toMatchObject({ kind: 'note', text: 'uno\ndos' });
  });

  it('keeps a color chosen since, and says so', async () => {
    const { fake, svc } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'D', text: 'x' })).notes[0]!;
    await svc.update([n.id], { color: 'red', pinned: true });
    fake.external(n.id, { color: 'BLUE' });
    const r = await svc.undo();
    expect(svc.resolve(n.id)).toMatchObject({ color: 'BLUE', pinned: false });
    expect(r.warnings.join()).toContain('The color of "D" was changed again since');
  });

  it('does not bring back an item the user deleted since', async () => {
    const { fake, svc } = await setup();
    const n = (await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a' }, { text: 'b' }] })).notes[0]!;
    await svc.updateItems(n.id, [{ item: 'a', checked: true }, { item: 'b', checked: true }]);
    fake.seed({ id: n.items[0]!.id, timestamps: { deleted: new Date().toISOString() } });
    const r = await svc.undo();
    expect(svc.resolve(n.id).items.map((i) => [i.text, i.checked])).toEqual([['b', false]]);
    expect(r.warnings.join()).toContain('"a": it no longer exists');
  });

  it('counts as done when everything was put back by hand already', async () => {
    const { fake, svc } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'D', text: 'x' })).notes[0]!;
    await svc.update([n.id], { pinned: true });
    await svc.update([n.id], { color: 'red' });
    fake.external(n.id, { color: 'DEFAULT' });
    expect((await svc.undo()).summary).toContain('already as before');
    await svc.undo(); // goes on to the one before
    expect(svc.resolve(n.id).pinned).toBe(false);
  });
});

it('puts a removed item back with the ones that were nested under it', async () => {
  const { svc } = await setup();
  const n = (await svc.create({ kind: 'list', title: 'S', items: [{ text: 'Dairy' }, { text: 'milk', indent: true }, { text: 'Meat' }] })).notes[0]!;
  await svc.removeItems(n.id, { items: ['Dairy'] });
  expect(shape(svc.resolve(n.id))).toEqual(['milk', 'Meat']);
  await svc.undo();
  expect(shape(svc.resolve(n.id))).toEqual(['Dairy', '>milk', 'Meat']);
});

it('undoes entries written before 0.3.0, which do not say how the change left the note', async () => {
  const { svc, journal } = await setup();
  const n = (await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a' }, { text: 'b' }] })).notes[0]!;
  const append = journal.append.bind(journal);
  journal.append = async (e: JournalEntry) => append({ ...e, after: undefined });
  await svc.updateItems(n.id, [{ item: 'b', indent: 'indent', checked: true }]);
  await svc.undo();
  expect(shape(svc.resolve(n.id))).toEqual(['a', 'b']);
  expect(svc.resolve(n.id).items.some((i) => i.checked)).toBe(false);
});
