import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PolicyOptions } from '../../src/safety/policy.ts';
import type { UserError } from '../../src/services/errors.ts';
import { FakeKeep } from '../fake-keep/fake-keep.ts';
import { code, failure, openFake, shape } from '../open-fake.ts';

let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'superkeep-honest-results-'))));
afterEach(async () => rm(dir, { recursive: true, force: true }));

const setup = (policy: Partial<PolicyOptions> = {}, fake = new FakeKeep()) => openFake(dir, policy, fake);

describe('nothing is dropped or guessed in silence', () => {
  it('says when a label to remove does not exist', async () => {
    const { svc } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'A', text: 'x' })).notes[0]!;
    expect((await svc.update([n.id], { labels: { remove: ['Nope'] }, pinned: true })).warnings).toEqual(['There is no label "Nope", so none was removed.']);
  });

  it('refuses text together with items, and a note with nothing in it', async () => {
    const { svc, fake } = await setup();
    expect(await code(svc.create({ kind: 'list', title: 'A', text: 'For Saturday', items: [{ text: 'x' }] }))).toBe('invalid');
    expect(await code(svc.create({ kind: 'note' }))).toBe('invalid');
    expect(fake.topLevel()).toEqual([]);
  });

  it('warns when Keep keeps a shorter text or title than the one written', async () => {
    const { fake, svc } = await setup();
    const orig = fake.changes.bind(fake);
    fake.changes = async (q) => orig({ ...q, nodes: q.nodes?.map((n) => ({ ...n, ...(n.text ? { text: n.text.slice(0, 10) } : {}), ...(n.title ? { title: n.title.slice(0, 5) } : {}) })) });
    const r = await svc.create({ kind: 'note', title: 'Vacaciones', text: 'a text that is too long' });
    expect(r.warnings).toEqual(['Keep kept only the first 5 of the 10 characters of the title.', 'Keep kept only the first 10 of the 23 characters of the text.']);
    const u = await svc.update([r.notes[0]!.id], { text: { mode: 'append', value: 'more' } });
    expect(u.warnings.join()).toContain('Keep kept only the first 10');
  });

  it('a history that cannot be written does not turn a saved change into an error', async () => {
    const { fake, svc, journal } = await setup();
    journal.append = async () => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    };
    const r = await svc.create({ kind: 'note', title: 'A', text: 'x' });
    expect(fake.topLevel().length).toBe(1);
    expect(r.journalId).toBeUndefined();
    expect(r.warnings.join()).toContain('saved in Keep, but SuperKeep could not add it to its history');
  });

  it('changes and counts a note named twice once', async () => {
    const { svc } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'A', text: 'x' })).notes[0]!;
    const r = await svc.update([n.id, 'A'], { color: 'red' });
    expect(r.notes.length).toBe(1);
    expect(r.summary).toContain('"A"');
  });

  it('replaces only a text that was read whole, also after another change to the note', async () => {
    const { svc, fake } = await setup();
    fake.seed({ id: 'long', type: 'NOTE', parentId: 'root', title: 'Long', sortValue: '1', timestamps: {} });
    fake.seed({ id: 'body', type: 'LIST_ITEM', parentId: 'long', text: 'written by the user '.repeat(1000), timestamps: {} });
    await svc.update(['long'], { color: 'red' });
    expect(await code(svc.update(['long'], { text: { mode: 'replace', value: 'x' } }))).toBe('conflict');
    svc.markSeen([svc.resolve('long')]);
    await svc.update(['long'], { text: { mode: 'append', value: 'more' } });
    expect(await code(svc.update(['long'], { text: { mode: 'replace', value: 'x' } }))).toBe('ok');
  });

  it('writes nothing into a note in the trash, which Keep empties', async () => {
    const { svc } = await setup();
    const make = async (title: string) => (await svc.create({ kind: 'list', title, items: [{ text: 'a' }] })).notes[0]!.id;
    const [old, now] = [await make('Old'), await make('Now')];
    await svc.update([old], { trashed: true });
    const refused = [svc.addItems(old, [{ text: 'b' }]), svc.updateItems(old, [{ item: 'a', text: 'b' }]), svc.updateItems(now, [{ item: 'a', toList: old }]), svc.update([old], { title: 'New' })];
    for (const p of refused) expect((await failure(p)).message).toContain('"Old" is in the trash. Restore it first');
    expect(shape(svc.resolve(now))).toEqual(['a']);
    expect(await code(svc.update([old], { title: 'New', trashed: false }))).toBe('ok');
  });

  it('counts only the notes that did go to the trash', async () => {
    const { svc, fake } = await setup({ confirm: { notes: 2, itemsRemoved: 10, itemsChecked: 25 } });
    const ids: string[] = [];
    for (const title of ['a', 'b']) ids.push((await svc.create({ kind: 'note', title })).notes[0]!.id);
    fake.refuse.add(ids[0]!).add(ids[1]!);
    expect(await code(svc.update(ids, { trashed: true }))).toBe('not_saved');
    fake.refuse.clear();
    expect(await code(svc.update(ids, { trashed: true }))).toBe('ok');
  });

  it('does everything asked for an item that went to another list with its parent', async () => {
    const { svc } = await setup();
    const a = (await svc.create({ kind: 'list', title: 'A', items: [{ text: 'P' }, { text: 'kid', indent: true }, { text: 'z' }] })).notes[0]!;
    const b = (await svc.create({ kind: 'list', title: 'B', items: [{ text: 'b1' }] })).notes[0]!;
    await svc.updateItems(a.id, [{ item: 'P', toList: 'B' }, { item: 'kid', toList: 'B', text: 'renamed', checked: true }]);
    expect(svc.resolve(b.id).items.map((i) => [i.text, i.checked, i.indent])).toEqual([['b1', false, 0], ['P', false, 0], ['renamed', true, 1]]);
  });

  it('takes the exact text of an item renamed in the same call over a part of another one', async () => {
    const { svc } = await setup();
    const n = (await svc.create({ kind: 'list', title: 'A', items: [{ text: 'milk' }, { text: 'eggs large' }] })).notes[0]!;
    await svc.updateItems(n.id, [{ item: 'milk', text: 'eggs' }, { item: 'eggs', checked: true }]);
    expect(svc.resolve(n.id).items.map((i) => [i.text, i.checked])).toEqual([['eggs', true], ['eggs large', false]]);
  });

  it('says what cannot be done before it asks the user, and marks text of others in the error', async () => {
    const { svc, fake } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'T', text: 'hello' })).notes[0]!;
    fake.external(n.id, { roleInfo: [{ email: 'me@example.com', role: 'O' }, { email: 'ana@example.com', role: 'W' }] });
    expect(await failure(svc.update([n.id], { text: { mode: 'edit', find: 'nope', replace: 'x' } }))).toMatchObject({ code: 'not_found', data: { currentText: 'hello', untrusted: true } });
  });

  it('shows which items checking all of them reaches, and asks again when they are others', async () => {
    const { svc, fake } = await setup({ confirm: { notes: 10, itemsRemoved: 10, itemsChecked: 1 } });
    const n = (await svc.create({ kind: 'list', title: 'A', items: [{ text: 'a' }, { text: 'b' }, { text: 'c', checked: true }] })).notes[0]!;
    const ask = await failure(svc.updateItems(n.id, [], { checkAll: true }));
    expect(ask.data?.preview).toMatchObject({ check: ['a', 'b'] });
    fake.external(n.items[0]!.id, { checked: true });
    fake.external(n.items[2]!.id, { checked: false });
    expect(await code(svc.updateItems(n.id, [], { checkAll: true }, { confirmed: String(ask.data?.fingerprint) }))).toBe('confirm_required');
  });

  it('trashes, shares and deletes only by the exact title or id', async () => {
    const { svc } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'Ideas cumpleaños', text: 'x' })).notes[0]!;
    const err: UserError = await svc.update(['Ideas'], { trashed: true }).catch((e) => e);
    expect(err).toMatchObject({ code: 'ambiguous', data: { candidates: [{ id: n.id }] } });
    expect(await code(svc.deleteForever(['Ideas'], { confirmed: true }))).toBe('ambiguous');
    expect(await code(svc.share('Ideas', { add: ['ana@example.com'] }, { confirmed: true }))).toBe('ambiguous');
    expect(svc.resolve('Ideas').id).toBe(n.id); // reading still finds it
    expect(await code(svc.update(['ideas cumpleanos'], { trashed: true }))).toBe('ok');
  });

  it('gives the current text back with a refused replace, and then accepts it', async () => {
    const { fake, svc } = await setup();
    fake.seed({ id: 'n', type: 'NOTE', parentId: 'root', title: 'A', sortValue: '1', timestamps: {} });
    fake.seed({ id: 'b', type: 'LIST_ITEM', parentId: 'n', text: 'viejo', sortValue: '1', timestamps: {} });
    const replace = () => svc.update(['A'], { text: { mode: 'replace', value: 'nuevo' } });
    expect(await replace().catch((e) => e)).toMatchObject({ code: 'conflict', data: { currentText: 'viejo' } });
    fake.external('b', { text: 'otro' });
    expect(await replace().catch((e) => e)).toMatchObject({ code: 'conflict', data: { currentText: 'otro' } });
    expect(await code(replace())).toBe('ok');
  });
});

describe('labels', () => {
  it('compares names without the spaces around them', async () => {
    const { svc } = await setup();
    await svc.manageLabels({ create: ['Work'] });
    await svc.manageLabels({ create: ['Work '] });
    await svc.manageLabels({ rename: [{ from: ' work', to: ' Work ' }] });
    expect(svc.labels().map((l) => l.name)).toEqual(['Work']);
  });

  it('are different when only a Japanese sound mark is: ハス is a lotus, バス a bus', async () => {
    const { svc } = await setup({ hideLabels: ['バス'] });
    await svc.manageLabels({ create: ['ハス', 'バス'] });
    const n = (await svc.create({ kind: 'note', title: 'x', text: 'y', labels: ['ハス'] })).notes[0]!;
    expect(svc.resolve(n.id).labels).toEqual(['ハス']);
  });

  it('named in the settings but not in Keep are reported: hiding by them does nothing', async () => {
    const { svc } = await setup({ hideLabels: ['Privdo'], protectLabels: ['fijas'], scopeLabel: ' Agente ' });
    await svc.manageLabels({ create: ['Privado', 'Fijas'] });
    expect(svc.unknownPolicyLabels()).toEqual(['Privdo', ' Agente ']);
  });
});

it('does not ask to delete zero notes when the trash holds only protected ones', async () => {
  const { svc } = await setup({ protectLabels: ['Fijas'] });
  await svc.manageLabels({ create: ['Fijas'] });
  const n = (await svc.create({ kind: 'note', title: 'x', text: 'y' })).notes[0]!;
  await svc.update([n.id], { labels: { add: ['Fijas'] }, trashed: true });
  const r = await svc.emptyTrash();
  expect(r.summary).toContain('SuperKeep may not change');
  expect(svc.views.get(n.id)).toBeDefined();
});
