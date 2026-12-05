import { describe, expect, it } from 'vitest';
import { STEP, planSortValues, topNoteSortValue } from '../../src/protocol/ordering.ts';

const items = (...values: (string | number)[]) => values.map((v, i) => ({ id: `i${i}`, sortValue: String(v) }));
const big = (s: string) => BigInt(s);

describe('planSortValues', () => {
  it('places items at the bottom below the last one', () => {
    const { values, renumbered } = planSortValues(items(30_000_000, 20_000_000), 2, { at: 'bottom' });
    expect(renumbered.size).toBe(0);
    expect(values.map(big)).toEqual([20_000_000n - STEP, 20_000_000n - 2n * STEP]);
  });

  it('places items at the top above the first one', () => {
    const { values } = planSortValues(items(30, 20), 2, { at: 'top' });
    expect(values.map(big)).toEqual([30n + 2n * STEP, 30n + STEP]);
  });

  it('places items between neighbours, keeping their order', () => {
    const { values } = planSortValues(items(3000, 1000), 3, { at: 'after', itemId: 'i0' });
    const v = values.map(big);
    expect(v[0]! < 3000n && v[0]! > v[1]! && v[1]! > v[2]! && v[2]! > 1000n).toBe(true);
  });

  it('renumbers when there is no room', () => {
    const { values, renumbered } = planSortValues(items(11, 10), 2, { at: 'after', itemId: 'i0' });
    const order = [renumbered.get('i0')!, ...values, renumbered.get('i1')!].map(big);
    expect(order).toEqual([...order].sort((a, b) => (a > b ? -1 : 1)));
    expect(order.every((x) => x > 0n)).toBe(true);
  });

  it('never goes negative at the bottom of small values', () => {
    const { values, renumbered } = planSortValues(items(5), 3, { at: 'bottom' });
    const all = [...values, ...renumbered.values()].map(big);
    expect(all.every((x) => x > 0n)).toBe(true);
  });

  it('handles values beyond 2^53', () => {
    expect(topNoteSortValue([{ id: 'a', sortValue: '9007199254740993' }])).toBe(String(9007199254740993n + STEP));
  });
});
