import { describe, expect, it } from 'vitest';
import { previewData, previewText } from '../../src/mcp/preview.ts';

const note = (title: string) => ({ id: '18c.abc', title, kind: 'list', updatedAt: '2026-12-01T00:00:00.000Z', archived: false, trashed: false });

describe('the question a person reads', () => {
  it('says what happens in plain lines, without ids or JSON', () => {
    expect(previewText('"Party supplies" is shared with sam@example.com: they will see the new items.', { note: note('Party supplies'), add: ['birthday cake', 'two\nlines'], sharedWith: ['sam@example.com'] })).toBe(
      '"Party supplies" is shared with sam@example.com: they will see the new items.\n\n+ birthday cake\n+ two ⏎ lines\nNote: "Party supplies"',
    );
    const long = previewText('This removes 30 items.', { note: note('L'), remove: Array.from({ length: 30 }, (_, k) => `i${k}`) });
    expect(long).toContain('− i0\n');
    expect(long).toContain('… and 19 more');
    expect(long).not.toMatch(/[{}]|18c/);
    expect(previewText('It is shared.', { notes: [note('A')], changes: 'text (edit)', find: 'a', replace: '' })).toBe('It is shared.\n\nChanges: text (edit)\nReplaces: a\nWith: (nothing)\nNote: "A"');
    expect(previewText('"X" was edited after this change.', { undo: 'Updated "X": text (append)', entry: 'e1', notes: [note('X')], replaces: [{ now: 'uno dos', back: 'uno' }] })).toContain('Now: uno dos\nGoes back to: uno');
  });

  it('says when there are more texts than it shows, and which items it checks', () => {
    const replaces = Array.from({ length: 7 }, (_, k) => ({ now: `now ${k}`, back: `back ${k}` }));
    expect(previewText('Edited since.', { replaces })).toContain('Goes back to: back 4\n… and 2 more texts');
    expect(previewText('This checks or unchecks 2 items.', { note: note('L'), check: ['a'], uncheck: ['b'] })).toBe('This checks or unchecks 2 items.\n\n☑ a\n☐ b\nNote: "L"');
  });

  it('cuts long lists in the data and says how many there are', () => {
    const data = previewData({ notes: Array.from({ length: 70 }, () => note('n')), toList: note('L') });
    expect([(data.notes as unknown[]).length, data.notes_total]).toEqual([50, 70]);
    expect(data.toList).toMatchObject({ title: 'L' });
  });
});
