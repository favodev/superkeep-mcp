import type { NoteView } from '../../src/protocol/model.ts';
import { describe, expect, it } from 'vitest';
import { moment, runSearch, type SearchParams } from '../../src/services/query.ts';
import { SearchIndex, fold } from '../../src/store/search.ts';

const note = (title: string, text = '', more: Partial<NoteView> = {}): NoteView => ({
  id: title, serverId: undefined, kind: 'note', title, text, items: [], labelIds: [], labels: [], color: 'DEFAULT', pinned: false, archived: false, trashed: false,
  createdAt: undefined, updatedAt: undefined, editedAt: undefined, trashedAt: undefined, attachments: [], links: [], collaborators: [], shared: false, ownedByMe: true,
  lastModifiedBy: undefined, reminder: undefined, category: undefined, revision: undefined, url: undefined, ...more,
});
const search = (notes: NoteView[], p: SearchParams) => {
  const index = new SearchIndex();
  index.rebuild(notes);
  const r = runSearch(notes, index, p);
  return { titles: r.notes.map((v) => v.title), partial: r.partial, ...(r.leftOut ? { leftOut: r.leftOut } : {}) };
};

describe('text without spaces between words', () => {
  const notes = [note('買い物', '今日は牛乳を買う'), note('会议', '明天下午开会讨论预算'), note('ซื้อของ', 'ซื้อนมและไข่ที่ตลาด'), note('장보기', '우유를 사기'), note('白猫 iPhone16を買う')];

  it('finds words inside Japanese, Chinese and Thai text, and Korean words with their particle', () => {
    for (const [query, title] of [['牛乳', '買い物'], ['预算', '会议'], ['讨论 预算', '会议'], ['ไข่', 'ซื้อของ'], ['우유', '장보기'], ['猫', '白猫 iPhone16を買う'], ['iphone16', '白猫 iPhone16を買う']] as const)
      expect(search(notes, { query }), query).toEqual({ titles: [title], partial: false });
  });

  it('does not take other text for a match', () => {
    expect(search(notes, { query: '牛肉' }).titles).toEqual([]);
    expect(search(notes, { query: '乳牛' }).titles).toEqual([]);
  });
});

it('strips accents, and keeps marks that make another letter', () => {
  expect(['Canción', 'Ñandú', 'ёлка', 'Ελλάς', 'مُحَمَّد'].map(fold)).toEqual(['cancion', 'nandu', 'елка', 'ελλας', 'محمد']);
  expect(fold('ハス')).not.toBe(fold('バス'));
  expect(fold('की')).not.toBe(fold('का'));
  expect(fold('한국')).toBe('한국');
});

it('says when no note has every word, counting only the notes the filters let through', () => {
  const notes = [note('wifi casa', 'clave 1234'), note('clave banco'), note('wifi playa', 'clave', { archived: true })];
  expect(search(notes, { query: 'wifi clave' })).toEqual({ titles: expect.arrayContaining(['wifi casa', 'wifi playa']), partial: false });
  expect(search(notes, { query: 'wifi playa', archived: false })).toEqual({ titles: ['wifi casa'], partial: true, leftOut: 1 });
  expect(search(notes, { query: 'nada' })).toEqual({ titles: [], partial: false });
});

it('does not take the start of a word for one of the short words of a query', () => {
  const notes = [note('Compras', 'tomates'), note('Ferretería', 'tornillos'), note('TV nueva'), note('白猫')];
  expect(search(notes, { query: 'house to-dos' })).toEqual({ titles: [], partial: false });
  expect(search(notes, { query: 'TV sala' })).toEqual({ titles: ['TV nueva'], partial: true });
  expect(search(notes, { query: '犬 白' })).toEqual({ titles: ['白猫'], partial: true });
  // With every word there, the start is enough, as when typing in a search box.
  expect(search(notes, { query: 'to' }).titles).toEqual(expect.arrayContaining(['Compras', 'Ferretería']));
});

describe('dates', () => {
  it('take a date without a time as that day on this computer', () => {
    const at = (h: number, m: number) => new Date(2026, 11, 7, h, m).toISOString();
    const notes = [note('late', '', { updatedAt: at(23, 30) }), note('early', '', { updatedAt: at(0, 30) }), note('before', '', { updatedAt: new Date(2026, 11, 6, 23, 59).toISOString() })];
    expect(search(notes, { updatedAfter: '2026-12-07', updatedBefore: '2026-12-08' }).titles).toEqual(['late', 'early']);
  });

  it('keep the zone of a full date and refuse days that do not exist', () => {
    expect(moment('2026-12-07T10:00:00Z')).toBe(Date.UTC(2026, 11, 7, 10));
    expect(moment('2026-02-30')).toBeNaN();
    expect(moment('ayer')).toBeNaN();
  });
});
