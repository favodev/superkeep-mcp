import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { orderItems } from '../../src/protocol/model.ts';
import type { RawNode } from '../../src/protocol/raw.ts';
import type { PolicyOptions } from '../../src/safety/policy.ts';
import { Checklist } from '../../src/services/checklist.ts';
import { UserError } from '../../src/services/errors.ts';
import type { NewItemInput } from '../../src/services/keep.ts';
import { FakeKeep } from '../fake-keep/fake-keep.ts';
import { code, openFake, shape } from '../open-fake.ts';

let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'superkeep-checklists-'))));
afterEach(async () => rm(dir, { recursive: true, force: true }));

const setup = (policy: Partial<PolicyOptions> = {}, fake = new FakeKeep()) => openFake(dir, policy, fake);

/** A list from its shape: "a", and ">b" for an item nested under it. */
async function listOf(...items: string[]) {
  const s = await setup();
  const inputs: NewItemInput[] = items.map((t) => ({ text: t.replace(/^>/, ''), ...(t.startsWith('>') ? { indent: true } : {}) }));
  const n = (await s.svc.create({ kind: 'list', title: 'L', items: inputs })).notes[0]!;
  return { ...s, id: n.id, now: () => shape(s.svc.resolve(n.id)) };
}

describe('several changes in one call', () => {
  it('indents several items at once under the same one', async () => {
    const { svc, id, now } = await listOf('a', 'b', 'c', 'd');
    await svc.updateItems(id, [{ item: 'b', indent: 'indent' }, { item: 'c', indent: 'indent' }]);
    expect(now()).toEqual(['a', '>b', '>c', 'd']);
  });

  it('moves each item in the list the change before left', async () => {
    const { svc, id, now } = await listOf('a', 'b', 'c', 'd');
    await svc.updateItems(id, [{ item: 'd', move: 'top' }, { item: 'c', move: { after: 'd' } }, { item: 'b', move: { after: 'c' } }]);
    expect(now()).toEqual(['d', 'c', 'b', 'a']);
    await svc.updateItems(id, [{ item: 'd', move: 'bottom' }, { item: 'c', move: 'bottom' }]);
    expect(now()).toEqual(['b', 'a', 'd', 'c']);
  });

  it('finds an item by its new text as well', async () => {
    const { svc, id, now } = await listOf('a', 'b', 'c');
    await svc.updateItems(id, [{ item: 'c', text: 'z' }, { item: 'a', move: { after: 'z' } }]);
    expect(now()).toEqual(['b', 'z', 'a']);
  });

  it('refuses contradictions instead of choosing one', async () => {
    const { svc, id } = await listOf('a', 'b');
    expect(await code(svc.updateItems(id, [], { checkAll: true, uncheckAll: true }))).toBe('invalid');
    expect(await code(svc.updateItems(id, [{ item: 'a', move: { after: 'a' } }]))).toBe('invalid');
    expect(await code(svc.updateItems(id, [{ item: 'a', toList: 'Otra', indent: 'indent' }]))).toBe('invalid');
  });
});

describe('nesting', () => {
  it('nests an item moved next to a nested one, and takes one moved elsewhere out', async () => {
    const { svc, id, now } = await listOf('Dairy', '>milk', '>cheese', 'Meat', 'yogurt');
    await svc.updateItems(id, [{ item: 'yogurt', move: { after: 'milk' } }]);
    expect(now()).toEqual(['Dairy', '>milk', '>yogurt', '>cheese', 'Meat']);
    await svc.updateItems(id, [{ item: 'milk', move: 'bottom' }]);
    expect(now()).toEqual(['Dairy', '>yogurt', '>cheese', 'Meat', 'milk']);
    // Moved after Dairy and indented: under Dairy.
    await svc.updateItems(id, [{ item: 'milk', move: { after: 'Dairy' }, indent: 'indent' }]);
    expect(now()).toEqual(['Dairy', '>yogurt', '>cheese', '>milk', 'Meat']);
  });

  it('puts an item taken out of the middle after the ones that stay nested', async () => {
    const { svc, id, now } = await listOf('Dairy', '>milk', '>cheese', 'Meat');
    await svc.updateItems(id, [{ item: 'milk', indent: 'unindent' }]);
    expect(now()).toEqual(['Dairy', '>cheese', 'milk', 'Meat']);
  });

  it('keeps one level only', async () => {
    const { svc, id, now } = await listOf('Dairy', '>milk', 'Meat', '>beef');
    expect(await code(svc.updateItems(id, [{ item: 'Meat', move: { after: 'milk' } }]))).toBe('invalid');
    expect(await code(svc.updateItems(id, [{ item: 'Meat', indent: 'indent' }]))).toBe('invalid');
    expect(await code(svc.updateItems(id, [{ item: 'Dairy', indent: 'indent' }]))).toBe('invalid');
    expect(now()).toEqual(['Dairy', '>milk', 'Meat', '>beef']);
  });

  it('says that nesting an open item unchecks the one above', async () => {
    const { svc, id } = await listOf('a', 'b');
    await svc.updateItems(id, [{ item: 'a', checked: true }]);
    const r = await svc.updateItems(id, [{ item: 'b', indent: 'indent' }]);
    expect(r.warnings.join()).toContain('"a" is unchecked');
    expect(r.notes[0]!.items[0]!.checked).toBe(false);
  });
});

describe('adding items', () => {
  it('nests under an item that is already there, and under one added in the same call', async () => {
    const { svc, id, now } = await listOf('Dairy', '>milk', 'Meat');
    await svc.addItems(id, [{ text: 'dairy' }, { text: 'cheese', indent: true }, { text: 'Fruit' }, { text: 'pears', indent: true }]);
    expect(now()).toEqual(['Dairy', '>milk', '>cheese', 'Meat', 'Fruit', '>pears']);
  });

  it('places items next to a nested one inside that group', async () => {
    const { svc, id, now } = await listOf('Dairy', '>milk', '>cheese', 'Meat');
    await svc.addItems(id, [{ text: 'cream' }], { placement: { after: 'milk' } });
    await svc.addItems(id, [{ text: 'Fruit' }, { text: 'pears', indent: true }], { placement: { before: 'Meat' } });
    expect(now()).toEqual(['Dairy', '>milk', '>cream', '>cheese', 'Fruit', '>pears', 'Meat']);
    expect(await code(svc.addItems(id, [{ text: 'X' }, { text: 'y', indent: true }], { placement: { after: 'milk' } }))).toBe('invalid');
  });

  it('adds an item once when the call names it twice, but the same one under two others twice', async () => {
    const { svc, id, now } = await listOf('a');
    await svc.addItems(id, [{ text: 'e' }, { text: 'E' }]);
    expect(now()).toEqual(['a', 'e']);
    await svc.addItems(id, [{ text: 'Mon' }, { text: 'gym', indent: true }, { text: 'Tue' }, { text: 'gym', indent: true }]);
    expect(now()).toEqual(['a', 'e', 'Mon', '>gym', 'Tue', '>gym']);
  });
});

describe('finding items by text', () => {
  it('never removes an item that only contains the text', async () => {
    const { svc, id, now } = await listOf('Milk 2 L', 'Buttermilk');
    const err = await svc.removeItems(id, { items: ['milk'] }).catch((e) => e);
    expect(err).toMatchObject({ code: 'ambiguous', data: { candidates: [{ text: 'Milk 2 L' }] } });
    expect(now()).toHaveLength(2);
  });

  it('takes whole words when one item has them, never the inside of a word', async () => {
    const { svc, id } = await listOf('Milk 2 L', 'Buttermilk', '牛乳を買う');
    await svc.updateItems(id, [{ item: 'milk', checked: true }, { item: '牛乳', checked: true }]);
    expect(svc.resolve(id).items.map((i) => i.checked)).toEqual([true, false, true]);
    expect(await code(svc.updateItems(id, [{ item: 'butter', checked: true }]))).toBe('ambiguous');
  });
});

describe('what Keep did not do', () => {
  it('is in the warnings: items it did not add, remove, move or indent', async () => {
    const { fake, svc, id } = await listOf('a', 'b', 'c');
    const orig = fake.changes.bind(fake);
    fake.changes = async (q) => orig({ ...q, nodes: undefined }); // Keep answers, and keeps nothing
    expect((await svc.addItems(id, [{ text: 'd' }])).warnings.join()).toContain('Keep did not keep "d"');
    expect((await svc.removeItems(id, { items: ['a'] })).warnings.join()).toContain('Keep did not remove "a"');
    expect((await svc.updateItems(id, [{ item: 'c', move: 'top' }])).warnings.join()).toContain('another order');
    expect((await svc.updateItems(id, [{ item: 'b', indent: 'indent' }])).warnings.join()).toContain('Keep kept "b" not indented');
  });
});

describe('Checklist, against a plain model of the list', () => {
  // A small deterministic generator, so a failure can be repeated.
  const random = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const node = (id: string, sortValue: bigint, under?: string): RawNode => ({ id, parentId: 'l', type: 'LIST_ITEM', text: id, sortValue: String(sortValue), ...(under ? { superListItemId: under } : {}) });

  it('writes values that show exactly the list asked for, whatever the values were', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const next = random(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!;
      // Lists from other apps: equal, tight and out of order values.
      const items: RawNode[] = [];
      let top: string | undefined;
      for (let k = 0; k < 8; k++) {
        const nested = top !== undefined && next() < 0.4;
        items.push(node(`i${k}`, BigInt(1 + Math.floor(next() * (seed % 3 === 0 ? 5 : 4_000_000))), nested ? top : undefined));
        if (!nested) top = `i${k}`;
      }
      const list = new Checklist(items);
      const fresh: RawNode[] = [];
      for (let step = 0; step < 6; step++) {
        const item = pick(list.items);
        const before = list.items.map((i) => i.id);
        try {
          const kind = Math.floor(next() * 5);
          if (kind === 0) list.indent(item);
          else if (kind === 1) list.unindent(item);
          else if (kind === 2 && list.items.length > 3) list.remove([item]);
          else if (kind === 3) {
            const n = node(`n${step}`, 0n);
            const { index, under } = list.place(pick(['top', 'bottom', { after: item.id }, { before: item.id }] as const));
            if (under) n.superListItemId = under;
            list.add([n], index);
            fresh.push(n);
          } else {
            const spot = pick(['top', 'bottom', { after: pick(list.items).id }, { before: pick(list.items).id }] as const);
            list.move(item, spot);
            const ids = list.items.map((i) => i.id);
            if (spot === 'top') expect(ids[0]).toBe(item.id);
            else if (typeof spot !== 'string' && 'before' in spot) expect(ids[ids.indexOf(spot.before as string) - 1]).toBe(list.family(item.id).at(-1)!.id);
          }
        } catch (err) {
          if (!(err instanceof UserError)) throw err;
          expect(list.items.map((i) => i.id)).toEqual(before); // a refused change leaves the list alone
        }
      }
      // What Keep ends up with: the old items with the changes on top, and the new ones.
      const written = new Map(items.map((i) => [i.id, i]));
      for (const n of [...fresh.filter((f) => list.get(f.id)), ...list.changes()]) {
        if (n.timestamps?.deleted && !n.timestamps.deleted.startsWith('1970')) written.delete(n.id);
        else written.set(n.id, n);
      }
      const kept = orderItems([...written.values()]);
      expect(kept.map((i) => [i.id, i.superListItemId ?? null]), `seed ${seed}`).toEqual(list.items.map((i) => [i.id, i.superListItemId ?? null]));
      // Two siblings with the same value would show in any order.
      if (list.changedIds().length || fresh.length) expect(new Set(kept.map((i) => `${i.superListItemId ?? ''}/${i.sortValue}`)).size, `seed ${seed}`).toBe(kept.length);
    }
  });
});
