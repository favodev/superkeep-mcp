import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { childIndex, toNoteView } from '../../src/protocol/model.ts';
import { applyResponse, emptyState } from '../../src/protocol/sync.ts';
import { encrypt, newKey } from '../../src/store/crypto.ts';
import { Journal } from '../../src/store/journal.ts';
import { SearchIndex, fold } from '../../src/store/search.ts';
import { SnapshotStore } from '../../src/store/snapshot.ts';
import { recorded, synthetic } from '../helpers.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'superkeep-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const stateFrom = (response: any) => {
  const s = emptyState();
  applyResponse(s, response, { full: true, changed: new Set(), removed: new Set(), labelsChanged: false });
  return s;
};

describe('SnapshotStore', () => {
  it('round-trips the sync state, encrypted', async () => {
    const key = newKey();
    const store = new SnapshotStore(dir, 'Test@Example.com', key);
    const state = stateFrom(recorded('03-full-sync').response);
    await store.save(state);
    const raw = await readFile(store.file);
    expect(raw.includes(Buffer.from('Fixture text note'))).toBe(false);
    const loaded = await store.load();
    expect(loaded?.toVersion).toBe(state.toVersion);
    expect(loaded?.nodes.size).toBe(9);
    expect(loaded?.labels.size).toBe(1);
  });

  it('ignores a file it cannot decrypt', async () => {
    const store = new SnapshotStore(dir, 'a@example.com', newKey());
    await store.save(emptyState());
    expect(await new SnapshotStore(dir, 'a@example.com', newKey()).load()).toBeNull();
    expect(await new SnapshotStore(dir, 'b@example.com', newKey()).load()).toBeNull();
    await writeFile(store.file, 'garbage');
    expect(await store.load()).toBeNull();
  });
});

describe('Journal', () => {
  it('appends, reads back, drops expired entries, and knows an entry was undone from the undo itself', async () => {
    const now = Date.parse('2026-12-04T12:00:00Z');
    const journal = new Journal(dir, 'a@example.com', newKey(), { retentionDays: 30, now: () => now });
    const base = { tool: 'keep_update', summary: 's', noteIds: ['n'], before: [], created: [] };
    await journal.append({ ...base, id: 'old', at: '2026-10-01T00:00:00Z' });
    await journal.append({ ...base, id: 'new', at: '2026-12-04T11:00:00Z' });
    expect((await journal.entries()).map((e) => e.id)).toEqual(['new']);
    await journal.append({ ...base, tool: 'keep_undo', id: 'u1', at: '2026-12-04T11:30:00Z', undoOf: 'new' });
    expect((await journal.get('new'))?.undone).toBe('u1');
    expect((await journal.get('u1'))?.undoOf).toBe('new');
    const text = await readFile(journal.file, 'utf8');
    expect(text.includes('keep_update')).toBe(false);
  });

  it('still reads journals that stored undone on the entry (before 0.2.2)', async () => {
    const key = newKey();
    const journal = new Journal(dir, 'a@example.com', key);
    const base = { tool: 'keep_update', summary: 's', noteIds: ['n'], before: [], created: [], at: new Date().toISOString() };
    // 0.2.1 rewrote the file with `undone` on the entry and nothing on the undo.
    const line = (e: object) => encrypt(key, Buffer.from(JSON.stringify(e)), 'superkeep-journal:a@example.com').toString('base64');
    await writeFile(journal.file, `${line({ ...base, id: 'e1', undone: 'u1' })}\n${line({ ...base, tool: 'keep_undo', id: 'u1' })}\n`);
    expect((await journal.get('e1'))?.undone).toBe('u1');
    expect((await journal.get('u1'))?.undoOf).toBe('e1');
  });

  it('keeps every entry when two processes write at once, and while one prunes', async () => {
    const key = newKey();
    const now = Date.parse('2026-12-04T12:00:00Z');
    const a = new Journal(dir, 'me@example.com', key, { now: () => now });
    const b = new Journal(dir, 'me@example.com', key, { now: () => now });
    const entry = (id: string, at = new Date(now).toISOString()) => ({ id, at, tool: 'keep_update', summary: id, noteIds: [], before: [], created: [] });
    await a.append(entry('expired', '2026-10-01T00:00:00Z'));
    await a.append(entry('e1'));
    // A undoes e1 while B writes: nothing is rewritten, so nothing is lost.
    await Promise.all([a.append({ ...entry('u1'), tool: 'keep_undo', undoOf: 'e1' }), b.append(entry('e2'))]);
    // A prunes (the one rewrite) while B keeps appending.
    await Promise.all([a.prune(), ...Array.from({ length: 20 }, (_, k) => b.append(entry(`b${k}`)))]);
    const ids = (await b.entries()).map((e) => e.id);
    expect(ids).not.toContain('expired');
    expect(new Set(ids)).toEqual(new Set(['e1', 'u1', 'e2', ...Array.from({ length: 20 }, (_, k) => `b${k}`)]));
    expect((await b.get('e1'))?.undone).toBe('u1');
  });

  it('takes over a lock left by a process that died', async () => {
    const journal = new Journal(dir, 'me@example.com', newKey());
    // A pid that is not running (the largest pid no system hands out).
    await writeFile(`${journal.file}.lock`, '4194304');
    const entry = { id: 'e1', at: new Date().toISOString(), tool: 'keep_update', summary: 's', noteIds: [], before: [], created: [] };
    await journal.append(entry);
    expect((await journal.entries()).map((e) => e.id)).toEqual(['e1']);
  });

  it('takes entries past retention out of the file, not only out of what it returns', async () => {
    const now = Date.parse('2026-12-04T12:00:00Z');
    const journal = new Journal(dir, 'a@example.com', newKey(), { retentionDays: 30, now: () => now });
    const base = { tool: 'keep_update', summary: 's', noteIds: ['n'], before: [], created: [] };
    await journal.append({ ...base, id: 'old-1', at: '2026-09-01T00:00:00Z' });
    await journal.append({ ...base, id: 'old-2', at: '2026-10-01T00:00:00Z' });
    await journal.append({ ...base, id: 'new', at: '2026-12-04T11:00:00Z' });
    const lines = async () => (await readFile(journal.file, 'utf8')).split('\n').filter(Boolean).length;
    // Reading skips them and leaves the file alone.
    expect((await journal.entries()).map((e) => e.id)).toEqual(['new']);
    expect(await lines()).toBe(3);
    expect((await journal.prune()).map((e) => e.id)).toEqual(['new']);
    expect(await lines()).toBe(1);
    // Nothing expired: the file is not rewritten.
    const before = await readFile(journal.file, 'utf8');
    await journal.prune();
    expect(await readFile(journal.file, 'utf8')).toBe(before);
  });
});

describe('SearchIndex', () => {
  const index = new SearchIndex();
  const viewsOf = (response: any) => {
    const state = stateFrom(response);
    const kids = childIndex(state.nodes.values());
    return [...state.nodes.values()].filter((n) => n.parentId === 'root').map((n) => toNoteView(n, kids.get(n.id) ?? [], state.labels, 'test@example.com'));
  };
  const build = () => {
    const views = [...viewsOf(synthetic('rich-content').response), ...viewsOf(recorded('03-full-sync').response)];
    index.rebuild(views);
    return views;
  };

  it('folds accents and case', () => {
    expect(fold('Canción ÁRBOL')).toBe('cancion arbol');
  });

  it('finds notes without accents, by OCR text, label, list item and prefix', () => {
    const views = build();
    const title = (id: string) => views.find((v) => v.id === id)!.title;
    expect(index.search('reunion').map((h) => title(h.id))).toEqual(['']); // image note: OCR only
    expect(index.search('linea tilde').map((h) => title(h.id))).toEqual(['Fixture text note']);
    expect(index.search('wholegr').map((h) => title(h.id))).toEqual(['Fixture list']);
    expect(index.search('trabajo').length).toBe(1);
    expect(index.search('dentist').map((h) => title(h.id))).toEqual(['Llamar al dentista']);
  });

  it('tolerates a typo in longer words', () => {
    build();
    expect(index.search('presupesto').length).toBe(1);
  });

  it('updates and removes documents', () => {
    const views = build();
    const list = views.find((v) => v.kind === 'list')!;
    index.upsert({ ...list, title: 'Supermercado' });
    expect(index.search('supermercado').map((h) => h.id)).toEqual([list.id]);
    index.remove(list.id);
    expect(index.search('supermercado')).toEqual([]);
  });
});
