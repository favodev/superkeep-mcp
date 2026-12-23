import { describe, expect, it } from 'vitest';
import type { ChangesRequest } from '../../src/protocol/api.ts';
import type { ChangesResponse } from '../../src/protocol/raw.ts';
import { SyncEngine, applyResponse, emptyState } from '../../src/protocol/sync.ts';
import { recorded } from '../helpers.ts';

const delta = () => ({ full: false, changed: new Set<string>(), removed: new Set<string>(), labelsChanged: false });

describe('applyResponse with recorded fixtures', () => {
  it('builds the state from a full sync', () => {
    const state = emptyState();
    applyResponse(state, recorded('03-full-sync').response, delta());
    const top = [...state.nodes.values()].filter((n) => n.parentId === 'root');
    expect(top.map((n) => n.type).sort()).toEqual(['LIST', 'NOTE', 'NOTE']);
    expect(state.nodes.size).toBe(9);
    expect([...state.labels.values()].map((l) => l.name)).toEqual(['superkeep-fixture']);
    expect(state.toVersion).toBeTruthy();
    expect(state.userInfo && 'labels' in state.userInfo).toBe(false);
  });

  it('applies an edit made on another device', () => {
    const state = emptyState();
    applyResponse(state, recorded('03-full-sync').response, delta());
    const d = delta();
    applyResponse(state, recorded('07-incremental-after-edit').response, d);
    const list = [...state.nodes.values()].find((n) => n.type === 'LIST')!;
    expect(list.title).toBe('Fixture list (renamed)');
    expect(list.isPinned).toBe(true);
    const milk = [...state.nodes.values()].find((n) => n.text === 'milk')!;
    expect(milk.checked).toBe(true);
    expect(d.changed.has(list.id)).toBe(true);
  });

  it('removes a note deleted forever, with its children, from a tombstone', () => {
    const state = emptyState();
    applyResponse(state, recorded('03-full-sync').response, delta());
    const archived = [...state.nodes.values()].find((n) => n.title === 'Fixture archived note')!;
    const body = [...state.nodes.values()].find((n) => n.parentId === archived.id)!;
    const d = delta();
    applyResponse(state, recorded('11-incremental-after-delete').response, d);
    expect(state.nodes.has(archived.id)).toBe(false);
    expect(state.nodes.has(body.id)).toBe(false);
    expect(d.removed.has(archived.id)).toBe(true);
    expect(d.removed.has(body.id)).toBe(true);
  });

  it('treats userInfo without labels as "no labels left"', () => {
    const state = emptyState();
    applyResponse(state, recorded('03-full-sync').response, delta());
    const d = delta();
    applyResponse(state, recorded('13-incremental-after-label-delete').response, d);
    expect(state.labels.size).toBe(0);
    expect(d.labelsChanged).toBe(true);
  });

  it('keeps labels when an incremental response has no userInfo', () => {
    const state = emptyState();
    applyResponse(state, recorded('03-full-sync').response, delta());
    applyResponse(state, recorded('05-incremental-empty').response, delta());
    expect(state.labels.size).toBe(1);
  });
});

/** A scripted ChangesClient: returns queued responses and records requests. */
function scripted(responses: (ChangesResponse | Error)[]) {
  const requests: ChangesRequest[] = [];
  return {
    requests,
    async changes(req: ChangesRequest): Promise<ChangesResponse> {
      requests.push(req);
      const next = responses.shift();
      if (!next) throw new Error('no more scripted responses');
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const node = (id: string, extra: object = {}) => ({ id, type: 'NOTE', parentId: 'root', title: id, ...extra });

describe('SyncEngine', () => {
  it('follows truncated pages with the newest cursor', async () => {
    const api = scripted([
      { toVersion: 'v1', truncated: true, nodes: [node('a')] },
      { toVersion: 'v2', truncated: false, nodes: [node('b')] },
    ]);
    const engine = new SyncEngine(api);
    const d = await engine.sync();
    expect(d.full).toBe(true);
    expect(api.requests.map((r) => r.targetVersion)).toEqual([undefined, 'v1']);
    expect(engine.state.toVersion).toBe('v2');
    expect([...engine.state.nodes.keys()]).toEqual(['a', 'b']);
  });

  it('starts over on forceFullResync', async () => {
    const api = scripted([
      { toVersion: 'v1', nodes: [node('a'), node('gone')] },
      { forceFullResync: true },
      { toVersion: 'v9', nodes: [node('a')] },
    ]);
    const engine = new SyncEngine(api);
    await engine.sync();
    const d = await engine.sync();
    expect(api.requests.map((r) => r.targetVersion)).toEqual([undefined, 'v1', undefined]);
    expect(d.full).toBe(true);
    expect(d.removed.has('gone')).toBe(true);
    expect(engine.state.nodes.has('gone')).toBe(false);
  });

  it('keeps the old state when a full sync fails half way', async () => {
    const api = scripted([
      { toVersion: 'v1', nodes: [node('a')] },
      { toVersion: 'p1', truncated: true, nodes: [node('b')] },
      new Error('network down'),
    ]);
    const engine = new SyncEngine(api);
    await engine.sync();
    await expect(engine.sync({ full: true })).rejects.toThrow('network down');
    expect(engine.state.toVersion).toBe('v1');
    expect([...engine.state.nodes.keys()]).toEqual(['a']);
  });

  it('reports what a sync that failed half way had merged with the next one', async () => {
    const api = scripted([
      { toVersion: 'v1', nodes: [node('a'), node('b')] },
      { toVersion: 'v2', truncated: true, nodes: [node('a', { title: 'new' }), { id: 'b', timestamps: { deleted: '2026-12-01T00:00:00.000Z' } }] },
      new Error('network down'),
      { toVersion: 'v3', nodes: [node('c')] },
      { toVersion: 'v3', nodes: [] },
    ]);
    const engine = new SyncEngine(api);
    await engine.sync();
    await expect(engine.sync()).rejects.toThrow('network down');
    const d = await engine.sync();
    expect([[...d.changed].sort(), [...d.removed]]).toEqual([['a', 'c'], ['b']]);
    expect((await engine.sync()).changed.size).toBe(0); // once
  });

  it('reports a full resync a write set off with the next sync', async () => {
    const api = scripted([{ toVersion: 'v1', nodes: [node('a'), node('gone')] }, { forceFullResync: true }, { toVersion: 'v9', nodes: [node('a')] }, { toVersion: 'v9', nodes: [] }]);
    const engine = new SyncEngine(api);
    await engine.sync();
    await expect(engine.exclusive(() => engine.writeUnlocked([node('a')]))).rejects.toThrow('full resync');
    const d = await engine.sync();
    expect([d.full, d.removed.has('gone')]).toEqual([true, true]);
  });

  it('writes at the current cursor, merges the response and reports failures', async () => {
    const api = scripted([
      { toVersion: 'v1', nodes: [node('a')] },
      { toVersion: 'v2', nodes: [node('a', { title: 'new' })], writeResults: [{ id: 'a', status: 'SUCCESS' }, { id: 'x', status: 'FAILED' }] },
    ]);
    const engine = new SyncEngine(api);
    await engine.sync();
    const out = await engine.exclusive(() => engine.writeUnlocked([node('a', { title: 'new' })]));
    expect(api.requests[1]!.targetVersion).toBe('v1');
    expect(engine.get('a')!.title).toBe('new');
    expect(out.failed).toEqual([{ id: 'x', status: 'FAILED' }]);
  });

  it('never interleaves exclusive sections', async () => {
    const engine = new SyncEngine(scripted([]));
    const order: string[] = [];
    const slow = engine.exclusive(async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('a-end');
    });
    const fast = engine.exclusive(async () => {
      order.push('b');
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(['a-start', 'a-end', 'b']);
  });
});
