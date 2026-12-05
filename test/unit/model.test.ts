import { describe, expect, it } from 'vitest';
import { childIndex, toNoteView } from '../../src/protocol/model.ts';
import { applyResponse, emptyState } from '../../src/protocol/sync.ts';
import { recorded, synthetic } from '../helpers.ts';

function views(response: any, email = 'test@example.com') {
  const state = emptyState();
  applyResponse(state, response, { full: true, changed: new Set(), removed: new Set(), labelsChanged: false });
  const kids = childIndex(state.nodes.values());
  return [...state.nodes.values()]
    .filter((n) => n.parentId === 'root')
    .map((n) => toNoteView(n, kids.get(n.id) ?? [], state.labels, email));
}

describe('toNoteView', () => {
  it('orders list items like Keep, with indented children under their parent', () => {
    const list = views(recorded('03-full-sync').response).find((v) => v.kind === 'list')!;
    expect(list.items.map((i) => `${'  '.repeat(i.indent)}${i.checked ? '[x]' : '[ ]'} ${i.text}`)).toEqual([
      '[ ] milk',
      '[ ] bread',
      '  [ ] wholegrain',
      '[x] eggs',
    ]);
    expect(list.color).toBe('GREEN');
  });

  it('reads a text note body, labels by name and the trash sentinel', () => {
    const note = views(recorded('03-full-sync').response).find((v) => v.title === 'Fixture text note')!;
    expect(note.kind).toBe('note');
    expect(note.text).toBe('First line\nSegunda línea con tilde');
    expect(note.labels).toEqual(['superkeep-fixture']);
    expect(note.trashed).toBe(false);
    expect(note.url).toMatch(/^https:\/\/keep\.google\.com\/#NOTE\//);
  });

  it('reads attachments with OCR, sharing, reminders and links', () => {
    const all = views(synthetic('rich-content').response);
    const image = all.find((v) => v.attachments.some((a) => a.type === 'image'))!;
    expect(image.attachments[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg', ocrText: 'Reunión del lunes\nrevisar presupuesto', width: 4032 });
    expect(image.labels).toEqual(['trabajo']);

    const drawing = all.find((v) => v.attachments.some((a) => a.type === 'drawing'))!;
    expect(drawing.attachments[0]).toMatchObject({ mimeType: 'image/png', bytes: 40150 });

    const audio = all.find((v) => v.attachments.some((a) => a.type === 'audio'))!;
    expect(audio.attachments[0]).toMatchObject({ durationMs: 13475, ocrText: undefined });

    const shared = all.find((v) => v.shared)!;
    expect(shared.ownedByMe).toBe(false);
    expect(shared.collaborators).toEqual([
      { email: 'owner@example.com', role: 'owner' },
      { email: 'test@example.com', role: 'writer' },
    ]);

    const reminder = all.find((v) => v.reminder)!;
    expect(reminder.reminder).toEqual({ taskId: 'FIXTUREtaskId001' });
    expect(reminder.pinned).toBe(true);

    const link = all.find((v) => v.links.length)!;
    expect(link.links).toEqual([{ url: 'https://example.com/articulo', title: undefined }]);
    expect(link.archived).toBe(true);
  });
});
