// sortValue arithmetic. Keep shows higher sortValues first. The official apps
// space new notes 2^20 apart; values are decimal strings that can exceed 2^53,
// so everything here is BigInt. Values are kept positive.
import { toBig } from './model.ts';
import type { RawNode } from './raw.ts';

export const STEP = 1n << 20n;

/** sortValue for a new top-level note: above every existing one. */
export function topNoteSortValue(existing: RawNode[]): string {
  let max = 0n;
  for (const n of existing) {
    const v = toBig(n.sortValue);
    if (v > max) max = v;
  }
  return String(max + STEP);
}

export type Placement = { at: 'top' } | { at: 'bottom' } | { at: 'after'; itemId: string } | { at: 'before'; itemId: string };

export interface PlannedSort {
  /** sortValues for the new items, in the order they were given (top to bottom). */
  values: string[];
  /** Existing items renumbered to make room: id → new sortValue. */
  renumbered: Map<string, string>;
}

/**
 * sortValues for `count` new items inserted into `displayed` (items in the
 * order Keep shows them, top to bottom). New items keep their given order.
 * When there is no room, or the existing values are not descending, every
 * item is renumbered with even spacing.
 */
export function planSortValues(displayed: RawNode[], count: number, placement: Placement): PlannedSort {
  if (count < 1) return { values: [], renumbered: new Map() };
  let index: number;
  if (placement.at === 'top') index = 0;
  else if (placement.at === 'bottom') index = displayed.length;
  else {
    const i = displayed.findIndex((s) => s.id === placement.itemId);
    if (i === -1) throw new Error(`Item ${placement.itemId} not found`);
    index = placement.at === 'after' ? i + 1 : i;
  }
  const values = displayed.map((s) => toBig(s.sortValue));
  const upper = index > 0 ? values[index - 1] : undefined; // shown above: must be larger
  const lower = index < values.length ? values[index] : undefined; // shown below: must be smaller
  const n = BigInt(count);

  let out: bigint[] | undefined;
  if (upper === undefined && lower === undefined) {
    out = Array.from({ length: count }, (_, k) => BigInt(count - k) * STEP);
  } else if (upper === undefined) {
    out = Array.from({ length: count }, (_, k) => lower! + BigInt(count - k) * STEP);
  } else {
    const floor = lower ?? 0n;
    if (lower === undefined && upper - n * STEP > 0n) {
      out = Array.from({ length: count }, (_, k) => upper - BigInt(k + 1) * STEP);
    } else if (upper - floor > n) {
      const gap = (upper - floor) / (n + 1n);
      out = Array.from({ length: count }, (_, k) => upper - gap * BigInt(k + 1));
    }
  }
  if (out && out.every((v) => v > 0n)) return { values: out.map(String), renumbered: new Map() };

  const total = displayed.length + count;
  const renumbered = new Map<string, string>();
  const fresh: string[] = [];
  let slot = 0;
  for (let pos = 0; pos < total; pos++) {
    const value = String(BigInt(total - pos) * STEP);
    if (pos >= index && pos < index + count) fresh.push(value);
    else renumbered.set(displayed[slot++]!.id, value);
  }
  return { values: fresh, renumbered };
}
