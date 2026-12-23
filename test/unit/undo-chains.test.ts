// Undo when the list is not as the change left it: items created again by an
// earlier undo, changes undone out of order, edits from another device between.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PolicyOptions } from '../../src/safety/policy.ts';
import type { ItemOp, KeepService } from '../../src/services/keep.ts';
import { FakeKeep } from '../fake-keep/fake-keep.ts';
import { code, failure, openFake, shape } from '../open-fake.ts';

let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'superkeep-undo-chains-'))));
afterEach(async () => rm(dir, { recursive: true, force: true }));

const setup = (policy: Partial<PolicyOptions> = {}) => openFake(dir, policy);
type Items = Parameters<KeepService['create']>[0]['items'];
const listOf = async (svc: KeepService, title: string, items: (string | NonNullable<Items>[number])[]) =>
  (await svc.create({ kind: 'list', title, items: items.map((i) => (typeof i === 'string' ? { text: i } : i)) })).notes[0]!;
const phoneItem = (fake: FakeKeep, note: string, text: string, sortValue: string, more = {}) =>
  fake.seed({ id: `phone-${text}`, type: 'LIST_ITEM', parentId: note, text, checked: false, sortValue, timestamps: {}, ...more });

describe('undoing several changes in a row', () => {
  it('goes on with an item the first undo had to create again', async () => {
    const { svc } = await setup();
    const n = await listOf(svc, 'L', ['milk', 'eggs']);
    await svc.addItems(n.id, [{ text: 'salt' }]);
    await svc.updateItems(n.id, [{ item: 'salt', checked: true }]);
    await svc.removeItems(n.id, { items: ['salt'] });
    await svc.undo();
    expect(svc.resolve(n.id).items.map((i) => [i.text, i.checked])).toEqual([['milk', false], ['eggs', false], ['salt', true]]);
    expect((await svc.undo()).warnings).toEqual([]);
    expect(svc.resolve(n.id).items.at(-1)).toMatchObject({ text: 'salt', checked: false });
    await svc.undo();
    expect(shape(svc.resolve(n.id))).toEqual(['milk', 'eggs']);
  });

  it('goes back through a conversion, and through a move to another list and back', async () => {
    const { svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'N', text: 'one' })).notes[0]!;
    await svc.update([note.id], { text: { mode: 'append', value: 'two' } });
    await svc.update([note.id], { kind: 'list' });
    await svc.undo();
    await svc.undo();
    expect(svc.resolve(note.id)).toMatchObject({ kind: 'note', text: 'one' });

    const [a, b] = [await listOf(svc, 'A', ['milk', 'a2']), await listOf(svc, 'B', ['b1'])];
    await svc.updateItems(a.id, [{ item: 'milk', toList: 'B' }]);
    await svc.updateItems(b.id, [{ item: 'milk', toList: 'A' }]);
    await svc.undo();
    expect([a, b].map((l) => shape(svc.resolve(l.id)))).toEqual([['a2'], ['b1', 'milk']]);
    await svc.undo();
    expect([a, b].map((l) => shape(svc.resolve(l.id)))).toEqual([['milk', 'a2'], ['b1']]);
  });

  it('undone at the same time, takes two changes and not the same one twice', async () => {
    const { svc } = await setup();
    const n = await listOf(svc, 'L', ['a', 'b', 'c']);
    await svc.updateItems(n.id, [{ item: 'a', checked: true }]);
    await svc.removeItems(n.id, { items: ['b'] });
    await Promise.all([svc.undo(), svc.undo()]);
    expect(svc.resolve(n.id).items.map((i) => [i.text, i.checked])).toEqual([['a', false], ['b', false], ['c', false]]);
  });

  it('after the undo of an undo, the change can be undone again', async () => {
    const { svc } = await setup();
    const n = await listOf(svc, 'L', ['milk', 'eggs']);
    const removal = await svc.removeItems(n.id, { items: ['milk'] });
    const undo = await svc.undo();
    await svc.undo(undo.journalId);
    expect(shape(svc.resolve(n.id))).toEqual(['eggs']);
    expect((await svc.history()).find((e) => e.id === removal.journalId)).toMatchObject({ undone: false });
    await svc.undo();
    expect(shape(svc.resolve(n.id))).toEqual(['milk', 'eggs']);
  });
});

describe('undo by id, with other changes since', () => {
  it('leaves the order of the others alone when the change had numbered the whole list again', async () => {
    const { svc, fake } = await setup();
    fake.seed({ id: 'L', type: 'LIST', parentId: 'root', title: 'L', sortValue: '1', timestamps: {} });
    ['a', 'b', 'c'].forEach((text, k) => fake.seed({ id: text, type: 'LIST_ITEM', parentId: 'L', text, sortValue: String(10 - k), timestamps: {} }));
    const added = await svc.addItems('L', [{ text: 'x' }], { placement: { after: 'a' } });
    await svc.addItems('L', [{ text: 'z' }]);
    await svc.undo(added.journalId);
    expect(shape(svc.resolve('L'))).toEqual(['a', 'b', 'c', 'z']);
  });

  it('puts an item back next to the neighbours it had', async () => {
    const { svc } = await setup();
    const n = await listOf(svc, 'L', ['a', 'b', 'c', 'd']);
    const moved = await svc.updateItems(n.id, [{ item: 'c', move: 'top' }]);
    await svc.addItems(n.id, [{ text: 'new' }], { placement: { after: 'a' } });
    await svc.updateItems(n.id, [{ item: 'd', move: { before: 'a' } }]);
    expect(shape(svc.resolve(n.id))).toEqual(['c', 'd', 'a', 'new', 'b']);
    await svc.undo(moved.journalId);
    expect(shape(svc.resolve(n.id))).toEqual(['d', 'a', 'new', 'b', 'c']);
  });

  it('leaves an item where someone moved it since, and says so', async () => {
    const { svc } = await setup();
    const n = await listOf(svc, 'L', ['a', 'b', 'c']);
    const first = await svc.updateItems(n.id, [{ item: 'c', move: 'top', text: 'C' }]);
    await svc.updateItems(n.id, [{ item: 'C', move: { after: 'a' } }]);
    const r = await svc.undo(first.journalId);
    expect(shape(svc.resolve(n.id))).toEqual(['a', 'c', 'b']);
    expect(r.warnings).toEqual(['The place of "c" in the list was changed again since, so it stays as it is.']);
  });

  it('never nests two levels, which would take the item out of sight', async () => {
    const { svc, fake } = await setup();
    const n = await listOf(svc, 'L', ['X', 'A', { text: 'B', indent: true }]);
    const out = await svc.updateItems(n.id, [{ item: 'B', indent: 'unindent' }]);
    await svc.updateItems(n.id, [{ item: 'A', indent: 'indent' }]);
    const r = await svc.undo(out.journalId);
    expect(shape(svc.resolve(n.id))).toEqual(['X', '>A', '>B']);
    expect(r.warnings).toEqual(['"B" went back next to "A" and not under it: that one is indented itself now.']);

    const m = await listOf(svc, 'M', ['X', 'A', { text: 'B', indent: true }]);
    await svc.removeItems(m.id, { items: ['B'] });
    const [x, a] = svc.resolve(m.id).items;
    fake.external(a!.id, { superListItemId: x!.id });
    await svc.undo();
    expect(shape(svc.resolve(m.id))).toEqual(['X', '>A', '>B']);
  });

  it('leaves an item nobody can place at the top level when it has items of its own now', async () => {
    const { svc } = await setup();
    const n = await listOf(svc, 'L', ['X', { text: 'A', indent: true }, 'B']);
    const out = await svc.updateItems(n.id, [{ item: 'A', indent: 'unindent' }]);
    await svc.updateItems(n.id, [{ item: 'B', indent: 'indent' }]);
    const r = await svc.undo(out.journalId, { confirmed: true }).catch((e) => e);
    expect(shape(svc.resolve(n.id))).toEqual(['X', 'A', '>B']);
    expect(JSON.stringify([r.message, r.warnings])).toContain('it has items indented under it now');
  });

  it('does not bring an item back to the list it left when it has moved on, or that list cannot take it', async () => {
    const { svc } = await setup();
    const [a, b, c] = [await listOf(svc, 'A', ['milk', 'a2']), await listOf(svc, 'B', ['b1']), await listOf(svc, 'C', ['c1'])];
    const first = await svc.updateItems(a.id, [{ item: 'milk', toList: 'B' }]);
    const second = await svc.updateItems(b.id, [{ item: 'milk', toList: 'C' }]);
    expect((await failure(svc.undo(first.journalId))).message).toContain('"milk" was moved or removed again since');
    await svc.update([b.id], { trashed: true });
    expect((await failure(svc.undo(second.journalId))).message).toContain('"milk" stays where it is: the list it came from is in the trash');
    expect([a, c].map((l) => shape(svc.views.get(l.id)!))).toEqual([['a2'], ['c1', 'milk']]);
  });

  it('brings a moved item back with what was changed on it in the other list', async () => {
    const { svc, fake } = await setup();
    const [a, b] = [await listOf(svc, 'A', ['milk', 'a2']), await listOf(svc, 'B', ['b1'])];
    await svc.updateItems(a.id, [{ item: 'milk', toList: 'B' }]);
    fake.external(svc.resolve(b.id).items.at(-1)!.id, { checked: true, text: 'milk, 2 L' });
    await svc.undo();
    expect(svc.resolve(a.id).items[0]).toMatchObject({ text: 'milk, 2 L', checked: true });
    expect(shape(svc.resolve(b.id))).toEqual(['b1']);
  });

  it('never adds a second body to a text note', async () => {
    const { svc } = await setup();
    const n = await listOf(svc, 'L', ['a', 'b']);
    const removal = await svc.removeItems(n.id, { items: ['b'] });
    await svc.update([n.id], { kind: 'note' });
    expect((await failure(svc.undo(removal.journalId))).message).toContain('Could not put back "b": "L" is a text note now.');
    expect(svc.resolve(n.id).text).toBe('a');
  });

  it('does not say it took out items that are not there by that id any more', async () => {
    const { svc } = await setup();
    const n = await listOf(svc, 'L', ['a']);
    const added = await svc.addItems(n.id, [{ text: 'b' }]);
    await svc.update([n.id], { kind: 'note' });
    await svc.update([n.id], { kind: 'list' });
    expect((await failure(svc.undo(added.journalId))).message).toContain('Not in "L" any more: "b"');
    expect(shape(svc.resolve(n.id))).toEqual(['a', 'b']);
  });

  it('leaves alone what a note says when it was converted again since', async () => {
    const { svc } = await setup();
    const n = await listOf(svc, 'L', ['a', 'b']);
    const first = await svc.update([n.id], { kind: 'note' });
    await svc.update([n.id], { kind: 'list' });
    await svc.addItems(n.id, [{ text: 'c' }]);
    expect((await failure(svc.undo(first.journalId))).message).toContain('converted again since');
    expect(shape(svc.resolve(n.id))).toEqual(['a', 'b', 'c']);
  });
});

describe('an undo that cannot be done', () => {
  it('stays to be done when Keep refuses it', async () => {
    const { svc, fake } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'N', text: 'one' })).notes[0]!;
    const change = await svc.update([n.id], { text: { mode: 'append', value: 'two' } });
    fake.refuse.add(n.id);
    expect((await failure(svc.undo())).message).toBe('Keep did not save the change (INVALID). Nothing changed.');
    fake.refuse.clear();
    expect((await svc.history()).map((e) => e.tool)).toEqual(['keep_update', 'keep_create']);
    await svc.undo(change.journalId);
    expect(svc.resolve(n.id).text).toBe('one');
  });

  it('is finished by the next one when Keep refused it in part, without doing the rest twice', async () => {
    const { svc, fake } = await setup();
    const [a, b] = [await listOf(svc, 'A', ['milk', 'a2']), await listOf(svc, 'B', ['b1'])];
    await svc.updateItems(a.id, [{ item: 'milk', toList: 'B' }]);
    fake.refuse.add(b.id);
    expect((await failure(svc.undo())).message).toContain('Call keep_undo again to undo the rest');
    fake.refuse.clear();
    await svc.undo();
    expect([a, b].map((l) => shape(svc.resolve(l.id)))).toEqual([['milk', 'a2'], ['b1']]);
  });

  it('is passed over going back one by one when everything was changed again since, and an error by id', async () => {
    const { svc, fake } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'N', text: 'one' })).notes[0]!;
    await svc.update([n.id], { pinned: true });
    const red = await svc.update([n.id], { color: 'red' });
    fake.external(n.id, { color: 'BLUE' });
    expect(await code(svc.undo(red.journalId))).toBe('conflict');
    const r = await svc.undo();
    expect(r.summary).toBe('Nothing left to undo of: Updated "N": color red');
    expect(r.warnings.join()).toContain('The color of "N" was changed again since');
    await svc.undo();
    expect(svc.resolve(n.id)).toMatchObject({ pinned: false, color: 'BLUE' });
  });

  it('names the change before one that deleted notes forever', async () => {
    const { svc } = await setup({ toolsets: ['core', 'write', 'history', 'danger'] });
    const [a, b] = [await listOf(svc, 'A', ['x']), await listOf(svc, 'B', ['y'])];
    const red = await svc.update([a.id], { color: 'red' });
    await svc.deleteForever([b.id], { confirmed: true });
    const err = await failure(svc.undo());
    expect(err).toMatchObject({ code: 'unsupported' });
    expect(err.message).toContain(`call keep_undo with id "${red.journalId}"`);
    expect(await svc.undoTargets(1)).toEqual({ ids: [red.journalId], forever: 1 });
  });
});

describe('undo asks like any other change', () => {
  it('before it moves many notes to the trash, or takes many items out', async () => {
    const { svc } = await setup({ confirm: { notes: 2, itemsRemoved: 2, itemsChecked: 25 } });
    for (const title of ['a', 'b', 'c']) await listOf(svc, title, ['x']);
    await svc.undo();
    await svc.undo();
    expect((await failure(svc.undo())).message).toBe('This moves 1 more note to the trash, after 2 in the last 10 minutes.');
    await svc.addItems('a', [{ text: 'p' }, { text: 'q' }, { text: 'r' }]);
    const err = await failure(svc.undo());
    expect(err.message).toBe('This removes 3 items.');
    expect(err.data?.preview).toMatchObject({ remove: ['p', 'q', 'r'] });
  });

  it('before it trashes a note someone went on writing in', async () => {
    const { svc, fake } = await setup();
    const n = await listOf(svc, 'Trip', ['a']);
    phoneItem(fake, n.id, 'from the phone', '1');
    const err = await failure(svc.undo());
    expect(err.message).toContain('"Trip" was edited after this change');
    expect(err.data?.preview).toMatchObject({ replaces: [{ now: 'Trip\na\nfrom the phone', back: 'moved to the trash' }] });
  });

  it('again when text past what the preview shows changed after the yes', async () => {
    const { svc, fake } = await setup();
    const long = 'x'.repeat(600);
    const n = (await svc.create({ kind: 'note', title: 'N', text: long })).notes[0]!;
    await svc.update([n.id], { text: { mode: 'append', value: 'A' } });
    const body = [...fake.store.values()].find((s) => s.node.parentId === n.id)!.node.id;
    fake.external(body, { text: `${long}\nA\nphone` });
    const yes = String((await failure(svc.undo())).data?.fingerprint);
    fake.external(body, { text: `${long}\nA\nphone, and something written after the preview` });
    expect(await code(svc.undo(undefined, { confirmed: yes }))).toBe('confirm_required');
  });

  it('before it takes away text an entry of an older version does not know about', async () => {
    const { svc, journal, fake } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'N', text: 'one' })).notes[0]!;
    const append = journal.append.bind(journal);
    journal.append = async (e) => append({ ...e, after: undefined });
    await svc.update([n.id], { text: { mode: 'append', value: 'two' } });
    fake.external([...fake.store.values()].find((s) => s.node.parentId === n.id)!.node.id, { text: 'one\ntwo\nthree' });
    const err = await failure(svc.undo());
    expect(err.message).toContain('An older version of SuperKeep recorded this change');
    expect(err.data?.preview).toMatchObject({ replaces: [{ now: 'one\ntwo\nthree', back: 'one' }] });
  });

  it('and does not drop an image attached to a note it would convert back', async () => {
    const { svc, fake } = await setup();
    const n = (await svc.create({ kind: 'note', title: 'N', text: 'one\ntwo' })).notes[0]!;
    await svc.update([n.id], { kind: 'list' });
    fake.seed({ id: 'img', type: 'BLOB', parentId: n.id, blob: { type: 'IMAGE', mimetype: 'image/png' }, timestamps: {} });
    expect(await failure(svc.undo())).toMatchObject({ code: 'unsupported' });
    expect(svc.resolve(n.id).attachments).toHaveLength(1);
  });
});

// Random changes to two lists, here and on another device, undone in any order.
// FUZZ_ROUNDS=500 looks harder.
const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 25);
describe('random changes', { timeout: 10_000 + ROUNDS * 1_000 }, () => {
  const random = (seed: number) => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

  async function world(seed: number) {
    const own = await mkdtemp(join(dir, 'w-'));
    const { svc, fake } = await openFake(own, { confirm: { notes: 100, itemsRemoved: 1000, itemsChecked: 1000 } });
    const next = random(seed);
    const pick = <T>(from: readonly T[]) => from[Math.floor(next() * from.length)]!;
    // Tight numbers leave no room between items, so adding one numbers the whole list again.
    const step = next() < 0.5 ? 1 : 1048576;
    for (const id of ['L', 'M']) {
      fake.seed({ id, type: 'LIST', parentId: 'root', title: id, sortValue: '1', timestamps: {} });
      let top: string | undefined;
      for (let k = 0; k < 5; k++) {
        const nested = top && next() < 0.4;
        fake.seed({ id: `${id}${k}`, type: 'LIST_ITEM', parentId: id, text: `${id}${k}`, checked: false, sortValue: String((10 - k) * step), timestamps: {}, ...(nested ? { superListItemId: top } : {}) });
        if (!nested) top = `${id}${k}`;
      }
    }
    await svc.refresh(true);
    let n = 0;
    /** One change made here, or undefined when Keep's rules refuse it. */
    const change = async () => {
      const id = pick(['L', 'M']);
      const v = svc.views.get(id)!;
      const [a, b] = [pick(v.items), pick(v.items)];
      const kind = Math.floor(next() * 9);
      const edit = (op: Omit<ItemOp, 'item'>) => a && svc.updateItems(id, [{ item: a.id, ...op }]);
      const run = () => {
        if (kind === 0) return svc.addItems(id, [{ text: `n${n++}` }, { text: `n${n++}`, indent: next() < 0.5 }], { placement: a && next() < 0.6 ? { after: a.id } : pick(['top', 'bottom'] as const) });
        if (kind === 1) return a && svc.removeItems(id, { items: [a.id] });
        if (kind === 2) return edit({ move: pick(['top', 'bottom', { after: b?.id ?? '' }, { before: b?.id ?? '' }] as const) });
        if (kind === 3) return edit({ indent: 'indent' });
        if (kind === 4) return edit({ indent: 'unindent' });
        if (kind === 5) return edit({ checked: next() < 0.6, text: `r${n++}` });
        if (kind === 6) return edit({ toList: id === 'L' ? 'M' : 'L' });
        if (kind === 7) return svc.update([id], { color: pick(['red', 'blue', 'default']), pinned: next() < 0.5 });
        return svc.update([id], { kind: v.kind === 'list' ? 'note' : 'list' });
      };
      const before = state();
      const made = await Promise.resolve(run()).catch((err: { code?: string }) => {
        if (!err.code) throw err;
      });
      return made?.journalId ? { id: made.journalId, before } : undefined;
    };
    const phone = async () => {
      const v = svc.views.get(pick(['L', 'M']))!;
      if (v.kind !== 'list') return;
      // Next to the last item, never with the number of another one: Keep does not say which of two equal ones goes first.
      const taken = new Set(v.items.map((i) => fake.get(i.id)!.sortValue));
      let place = BigInt(fake.get(v.items.at(-1)?.id ?? '')?.sortValue ?? 1);
      while (taken.has(String(place))) place++;
      phoneItem(fake, v.id, `p${n++}`, String(place));
      await svc.refresh(true);
    };
    const state = () =>
      JSON.stringify(['L', 'M'].map((id) => svc.views.get(id)!).map((v) => [v.kind, v.color, v.pinned, v.text, v.items.map((i) => `${'>'.repeat(i.indent)}${i.checked ? 'x' : ''}${i.text}`)]));
    /** What must hold of the raw lists in Keep whatever was undone. */
    const check = () => {
      const items = [...fake.store.values()].filter((s) => !s.tombstone && s.node.type === 'LIST_ITEM').map((s) => s.node);
      for (const i of items) {
        const parent = i.superListItemId ? fake.get(i.superListItemId) : undefined;
        if (!i.superListItemId) continue;
        expect(parent, `parent of ${i.text}`).toBeDefined();
        expect(parent!.superListItemId ?? null, `level of ${i.text}`).toBeNull();
        expect(parent!.parentId).toBe(i.parentId);
      }
      for (const id of ['L', 'M']) if (fake.get(id)!.type === 'NOTE') expect(items.filter((i) => i.parentId === id).length).toBeLessThanOrEqual(1);
    };
    return { svc, next, pick, change, phone, state, check };
  }

  it('undone one by one bring back every state there was', async () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const { svc, change, state } = await world(seed);
      const made = [];
      for (let k = 0; k < 8; k++) made.push(await change());
      for (const m of made.filter((c) => !!c).reverse()) {
        await svc.undo(undefined, { confirmed: true });
        expect(state(), `seed ${seed}`).toBe(m.before);
      }
    }
  });

  it('undone in any order keep the lists sound, and the undo of the undo brings back what there was', async () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const { svc, next, pick, change, phone, state, check } = await world(seed);
      for (let k = 0; k < 14; k++) {
        await change();
        if (next() < 0.3) await phone();
        const standing = (await svc.history(100)).filter((e) => !e.undone && !e.undoOf);
        if (next() < 0.6 || !standing.length) continue;
        const before = state();
        const undone = await svc.undo(pick(standing).id, { confirmed: true }).catch((err: { code?: string }) => {
          if (!err.code) throw err;
        });
        check();
        if (!undone || undone.summary.includes('already as before')) continue;
        await svc.undo(undone.journalId, { confirmed: true });
        expect(state(), `seed ${seed}`).toBe(before);
      }
    }
  });
});
