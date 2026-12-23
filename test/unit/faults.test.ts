// Fault injection: no write is lost and none is duplicated when the network
// fails before the request, after it (the answer is lost), or for a while.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newTopLevel } from '../../src/protocol/builders.ts';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy } from '../../src/safety/policy.ts';
import { UserError } from '../../src/services/errors.ts';
import { KeepService } from '../../src/services/keep.ts';
import { newKey } from '../../src/store/crypto.ts';
import { Journal } from '../../src/store/journal.ts';
import { FakeKeep } from '../fake-keep/fake-keep.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'superkeep-faults-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function setup() {
  const fake = new FakeKeep();
  const svc = new KeepService({
    email: 'me@example.com',
    engine: new SyncEngine(fake),
    policy: new Policy({ freshSeconds: 0 }),
    journal: new Journal(dir, 'me@example.com', newKey()),
  });
  await svc.init();
  await svc.refresh(true);
  return { fake, svc };
}

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
    return undefined;
  } catch (err) {
    if (err instanceof UserError) return err;
    throw err;
  }
};

/** Sync calls happen before and after each write; this skips to the write itself. */
function onWrite(fake: FakeKeep, what: 'fail' | 'lose', outage = 0) {
  const original = fake.changes.bind(fake);
  fake.changes = async (req) => {
    if (req.nodes?.length || req.labels) {
      fake.changes = original;
      if (what === 'fail') fake.failNext = new Error('socket hang up');
      else fake.loseNextResponse = new Error('socket hang up');
      fake.outageCalls = outage;
    }
    return original(req);
  };
}

describe('writes under network failures', () => {
  it('reports success when Google saved the change but the answer was lost', async () => {
    const { fake, svc } = await setup();
    onWrite(fake, 'lose');
    const r = await svc.create({ kind: 'list', title: 'Lista', items: [{ text: 'a' }] });
    expect(r.notes[0]!.title).toBe('Lista');
    expect(fake.topLevel()).toHaveLength(1);
    expect((await svc.history())[0]!.tool).toBe('keep_create');
  });

  it('appends exactly once when the answer is lost', async () => {
    const { fake, svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'Diario', text: 'uno' });
    onWrite(fake, 'lose');
    const r = await svc.update([notes[0]!.id], { text: { mode: 'append', value: 'dos' } });
    expect(r.notes[0]!.text).toBe('uno\ndos');
  });

  it('says it is safe to retry when the request never arrived, and journals nothing', async () => {
    const { fake, svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'T', text: 'x' });
    onWrite(fake, 'fail');
    const err = await failure(svc.update([notes[0]!.id], { pinned: true }));
    expect(err?.code).toBe('not_saved');
    expect(err?.message).toMatch(/safe to try again/);
    expect(fake.get(notes[0]!.id)!.isPinned).toBeFalsy();
    expect((await svc.history()).map((h) => h.tool)).toEqual(['keep_create']);
    const ok = await svc.update([notes[0]!.id], { pinned: true });
    expect(ok.notes[0]!.pinned).toBe(true);
  });

  it('says the outcome is unknown when it cannot look, and a retry with the same key does not duplicate', async () => {
    const { fake, svc } = await setup();
    onWrite(fake, 'lose', 1);
    const err = await failure(svc.create({ kind: 'note', title: 'Una vez', idempotencyKey: 'k' }));
    expect(err?.code).toBe('not_saved');
    expect(err?.message).toMatch(/Could not confirm/);
    const again = await svc.create({ kind: 'note', title: 'Una vez', idempotencyKey: 'k' });
    expect(again.notes[0]!.title).toBe('Una vez');
    expect(fake.topLevel()).toHaveLength(1);
  });

  it('knows its own change in the way Keep answers it, without the fields that are empty', async () => {
    const { fake, svc } = await setup();
    onWrite(fake, 'lose');
    const note = (await svc.create({ kind: 'note', text: 'no title' })).notes[0]!;
    onWrite(fake, 'lose');
    expect((await svc.update([note.id], { title: 'T' })).notes[0]!.title).toBe('T');
    onWrite(fake, 'lose');
    expect((await svc.update([note.id], { title: '' })).notes[0]!.title).toBe('');
    onWrite(fake, 'lose');
    expect((await svc.update([note.id], { kind: 'list' })).notes[0]!.kind).toBe('list');
    onWrite(fake, 'lose');
    expect((await svc.update([note.id], { kind: 'note' })).notes[0]!.text).toBe('no title');
    expect(fake.topLevel()).toHaveLength(1);
  });

  it('does not take a share that never reached Google for a done one', async () => {
    const { fake, svc } = await setup();
    const { notes } = await svc.create({ kind: 'note', title: 'T', text: 'x' });
    onWrite(fake, 'fail');
    expect((await failure(svc.share(notes[0]!.id, { add: ['ana@example.com'] }, { confirmed: true })))?.message).toMatch(/safe to try again/);
    onWrite(fake, 'lose');
    await svc.share(notes[0]!.id, { add: ['ana@example.com'] }, { confirmed: true });
    onWrite(fake, 'fail');
    expect((await failure(svc.share(notes[0]!.id, { remove: ['ana@example.com'] }, { confirmed: true })))?.code).toBe('not_saved');
    expect(svc.resolve(notes[0]!.id).collaborators.map((c) => c.email)).toContain('ana@example.com');
    expect((await svc.history()).map((h) => h.tool)).toEqual(['keep_share', 'keep_create']);
  });

  it('adds a change it could not check at first to the history, once it sees it in Keep', async () => {
    const { fake, svc } = await setup();
    onWrite(fake, 'lose', 1);
    expect((await failure(svc.create({ kind: 'note', title: 'Late', idempotencyKey: 'k' })))?.message).toMatch(/Could not confirm/);
    expect(await svc.history()).toEqual([]);
    await svc.create({ kind: 'note', title: 'Late', idempotencyKey: 'k' });
    expect((await svc.history()).map((h) => h.summary)).toEqual(['Created note "Late"']);
    await svc.undo();
    expect(svc.views.get(fake.topLevel()[0]!.id)!.trashed).toBe(true);

    onWrite(fake, 'fail', 1);
    expect((await failure(svc.create({ kind: 'note', title: 'Never' })))?.message).toMatch(/Could not confirm/);
    await svc.refresh(true);
    expect((await svc.history()).some((h) => h.summary.includes('Never'))).toBe(false);
  });

  it('keeps label changes when the answer is lost', async () => {
    const { fake, svc } = await setup();
    onWrite(fake, 'lose');
    await svc.manageLabels({ create: ['Casa'] });
    expect(fake.labels.map((l) => l.name)).toEqual(['Casa']);
    expect(svc.labels().map((l) => l.name)).toEqual(['Casa']);
  });

  it('removes items exactly once when the answer is lost', async () => {
    const { fake, svc } = await setup();
    const { notes } = await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a', checked: true }, { text: 'b' }] });
    onWrite(fake, 'lose');
    const r = await svc.removeItems(notes[0]!.id, { checked: true });
    expect(r.notes[0]!.items.map((i) => i.text)).toEqual(['b']);
  });
});

describe('sync paging', () => {
  it('finishes a big account however many pages it takes', async () => {
    const fake = new FakeKeep();
    fake.pageSize = 5;
    for (let i = 0; i < 1500; i++) fake.seed(newTopLevel('NOTE', { title: `n${i}`, sortValue: String(i) }));
    const engine = new SyncEngine(fake);
    await engine.sync();
    expect(engine.topLevel()).toHaveLength(1500);
  });

  it('stops when the server keeps sending the same page', async () => {
    let calls = 0;
    const stuck = { changes: async () => (calls++, { kind: 'notes#downSync', toVersion: 'v1', nodes: [], truncated: true }) as never };
    await expect(new SyncEngine(stuck).sync()).rejects.toThrow(/not advancing/);
    expect(calls).toBeLessThanOrEqual(4);
  });
});
