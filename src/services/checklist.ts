// A working copy of one checklist. Several changes asked for in one call are
// applied one after the other, each on the result of the one before ("move d
// to the top, then c after d"), and only the difference with the list as Keep
// has it is written.
//
// Keep has no positions: each item has a sortValue (higher shows first) and,
// when nested, the id of its parent. Every operation here says what the list
// should look like, and #arrange finds the values that show it that way,
// changing as few items as possible.
import { nestedUnder, orderItems, toBig } from '../protocol/model.ts';
import { deleteForeverPatch, patch } from '../protocol/builders.ts';
import { STEP, planSortValues } from '../protocol/ordering.ts';
import type { RawNode } from '../protocol/raw.ts';
import { UserError } from './errors.ts';
import { clip } from './text.ts';

/** Where items go, next to another one by id. */
export type Spot = 'top' | 'bottom' | { after: string } | { before: string };

const FIELDS = ['text', 'checked', 'superListItemId', 'sortValue'] as const;
const EMPTY = { text: '', checked: false, superListItemId: null, sortValue: '0' };

/** True when each group of siblings has falling sortValues in this order, so Keep shows exactly it. */
function falls(order: RawNode[]): boolean {
  const ids = new Set(order.map((i) => i.id));
  const last = new Map<string, bigint>();
  for (const item of order) {
    const group = nestedUnder(item, ids) ?? '';
    const value = toBig(item.sortValue);
    const above = last.get(group);
    if (above !== undefined && value >= above) return false;
    last.set(group, value);
  }
  return true;
}

export class Checklist {
  readonly #before: ReadonlyMap<string, RawNode>;
  #order: RawNode[];

  constructor(items: RawNode[]) {
    this.#before = new Map(items.map((i) => [i.id, i]));
    this.#order = orderItems(items.map((i) => structuredClone(i)));
  }

  /** The items as they stand now, in the order Keep would show them. */
  get items(): readonly RawNode[] {
    return this.#order;
  }

  get(id: string): RawNode | undefined {
    return this.#order.find((i) => i.id === id);
  }

  /** The item this one is nested under, if any. */
  parent(item: RawNode): string | undefined {
    return nestedUnder(item, new Set(this.#order.map((i) => i.id)));
  }

  /** The item and the ones nested under it. */
  family(id: string): RawNode[] {
    return this.#order.filter((i) => i.id === id || i.superListItemId === id);
  }

  /** The top-level item a new nested one would go under when placed at `index`: the one above it. */
  above(index: number): string | undefined {
    const item = this.#order[index - 1];
    return item && (this.parent(item) ?? item.id);
  }

  /** The place a spot means, and the item it puts things under when it is next to a nested one. */
  place(spot: Spot, without: RawNode[] = []): { index: number; under: string | undefined } {
    const rest = this.#order.filter((i) => !without.includes(i));
    if (spot === 'top') return { index: 0, under: undefined };
    if (spot === 'bottom') return { index: rest.length, under: undefined };
    const after = 'after' in spot;
    const id = after ? spot.after : spot.before;
    const at = rest.findIndex((i) => i.id === id);
    if (at === -1) throw new UserError('invalid', `"${this.get(id)?.text ?? id}" cannot be the place to put it: it is moving too, or it is no longer in the list.`);
    const under = this.parent(rest[at]!);
    if (under) return { index: after ? at + 1 : at, under };
    // After a top-level item means after the ones nested under it too.
    return { index: after ? at + rest.filter((i) => i.id === id || i.superListItemId === id).length : at, under: undefined };
  }

  /** Adds new items together at `index`. Nested ones must follow the item they are under. */
  add(nodes: RawNode[], index: number): void {
    if (nodes.length) this.#arrange(nodes, this.#order, index, true);
  }

  /** Takes items out. The ones nested under them stay where they are, one level up. */
  remove(items: RawNode[]): void {
    const gone = new Set(items.map((i) => i.id));
    const rest = this.#order.filter((i) => !gone.has(i.id));
    for (const item of rest) if (item.superListItemId && gone.has(item.superListItemId)) item.superListItemId = null;
    this.#arrange([], rest, 0);
  }

  /** Moves an item with its nested ones. Next to a nested item it nests there; anywhere else it is a top-level item. */
  move(item: RawNode, spot: Spot): void {
    const block = this.parent(item) ? [item] : this.family(item.id);
    const { index, under } = this.place(spot, block);
    if (under && block.length > 1)
      throw new UserError('invalid', `"${item.text}" has items nested under it, so it cannot go among the nested items of "${this.get(under)?.text}": Keep allows one level only.`);
    item.superListItemId = under ?? null;
    this.#arrange(block, this.#order.filter((i) => !block.includes(i)), index);
  }

  indent(item: RawNode): void {
    if (this.parent(item)) return;
    if (this.family(item.id).length > 1) throw new UserError('invalid', `"${item.text}" has indented items under it; Keep allows one level only.`);
    const index = this.#order.indexOf(item);
    const under = this.above(index);
    if (!under) throw new UserError('invalid', `"${item.text}" is the first item of the list, which cannot be indented.`);
    item.superListItemId = under;
    this.#arrange([item], this.#order.filter((i) => i !== item), index);
  }

  /** Back to the top level, after the items that stay nested where it was. */
  unindent(item: RawNode): void {
    const parent = this.parent(item);
    if (!parent) return;
    item.superListItemId = null;
    const rest = this.#order.filter((i) => i !== item);
    const last = rest.findLastIndex((i) => i.id === parent || i.superListItemId === parent);
    this.#arrange([item], rest, last + 1);
  }

  /** The items of the list as Keep has it that are different now, each with what changed. Taken out: undefined. */
  #diff(): Map<string, Partial<RawNode> | undefined> {
    const out = new Map<string, Partial<RawNode> | undefined>();
    const now = new Map(this.#order.map((i) => [i.id, i]));
    for (const [id, before] of this.#before) {
      const item = now.get(id);
      if (!item) {
        out.set(id, undefined);
        continue;
      }
      const diff: Partial<RawNode> = {};
      for (const k of FIELDS) if ((item[k] ?? EMPTY[k]) !== (before[k] ?? EMPTY[k])) (diff as Record<string, unknown>)[k] = item[k] ?? EMPTY[k];
      if (Object.keys(diff).length) out.set(id, diff);
    }
    return out;
  }

  /** Ids of the items that changed in any field, or in one that `counts`. */
  changedIds(counts: (field: string) => boolean = () => true): string[] {
    return [...this.#diff()].filter(([, diff]) => !diff || Object.keys(diff).some(counts)).map(([id]) => id);
  }

  /** What to write for the items Keep has. New items are not in it. */
  changes(): RawNode[] {
    return [...this.#diff()].map(([id, diff]) => (diff ? patch(this.#before.get(id)!, diff) : deleteForeverPatch(this.#before.get(id)!)));
  }

  /** Puts the items, new ones among them, in this order. The numbers they have stay when they show it already. */
  arrange(order: RawNode[]): void {
    if (!falls(order)) order.forEach((item, k) => (item.sortValue = String(BigInt(order.length - k) * STEP)));
    this.#order = order;
  }

  /** Puts `block` at `index` of `rest`, with new sortValues only where the ones there would show another order. */
  #arrange(block: RawNode[], rest: RawNode[], index: number, fresh = false): void {
    const order = [...rest.slice(0, index), ...block, ...rest.slice(index)];
    if (fresh || !falls(order)) {
      const plan = planSortValues(rest, block.length, index <= 0 ? { at: 'top' } : index >= rest.length ? { at: 'bottom' } : { at: 'after', itemId: rest[index - 1]!.id });
      block.forEach((item, k) => (item.sortValue = plan.values[k]!));
      for (const item of rest) item.sortValue = plan.renumbered.get(item.id) ?? item.sortValue;
    }
    // Items from other apps can have values that do not fall from top to bottom: then every one is numbered again.
    this.arrange(order);
  }
}

/** Keep's rule: a parent is only kept checked when all the items nested under it are. Unchecks the others, and says which. */
export function checkRule(items: readonly RawNode[]): string[] {
  const out: string[] = [];
  for (const parent of items) {
    if (!parent.checked || !items.some((i) => i.superListItemId === parent.id && !i.checked)) continue;
    parent.checked = false;
    out.push(`"${clip(parent.text ?? '', 60)}" is unchecked: Keep only keeps a parent checked when all its indented items are checked.`);
  }
  return out;
}
