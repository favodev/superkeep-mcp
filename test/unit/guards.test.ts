// The rules that keep a model from doing what the user did not ask for:
// hidden and protected notes against the label tools, notes other people can
// read, confirmations tied to the preview that was shown, and what is left
// behind when a change is only partly saved.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { previewFingerprint } from '../../src/safety/confirm.ts';
import { Policy, type PolicyOptions } from '../../src/safety/policy.ts';
import { UserError } from '../../src/services/errors.ts';
import { KeepService } from '../../src/services/keep.ts';
import { newKey } from '../../src/store/crypto.ts';
import { Journal } from '../../src/store/journal.ts';
import { FakeKeep, FakeMedia } from '../fake-keep/fake-keep.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'superkeep-guards-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function setup(policy: Partial<PolicyOptions> = {}) {
  const fake = new FakeKeep();
  const media = new FakeMedia(fake);
  const svc = new KeepService({
    email: 'me@example.com',
    engine: new SyncEngine(fake),
    policy: new Policy({ freshSeconds: 0, ...policy }),
    media,
    journal: new Journal(dir, 'me@example.com', newKey()),
  });
  await svc.init();
  await svc.refresh(true);
  return { fake, media, svc };
}

/** The error of a call that must fail. */
const failure = async (p: Promise<unknown>): Promise<UserError> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof UserError) return err;
    throw err;
  }
  throw new Error('expected the call to fail');
};

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof UserError) return err.code;
    throw err;
  }
};

/** Shares a note with other people, as another device would. */
function shareWith(fake: FakeKeep, noteId: string, ...emails: string[]) {
  fake.external(noteId, { roleInfo: [{ email: 'me@example.com', role: 'O' }, ...emails.map((email) => ({ email, role: 'W' }))] });
}

/** Labels made in the Keep app, not through SuperKeep. */
function addLabels(fake: FakeKeep, ...names: string[]) {
  for (const name of names) fake.labels.push({ mainId: `l-${name.toLowerCase()}`, name, timestamps: {} });
  fake.labelsV = ++fake.version;
}

const labelsOf = (fake: FakeKeep, noteId: string) => (fake.get(noteId)?.labelIds ?? []).filter((l) => !l.deleted || l.deleted.startsWith('1970')).map((l) => l.labelId);

describe('hidden notes and the label tools', () => {
  /** A hidden note that also carries an ordinary label, plus a visible note with that label. */
  async function hiddenWithLabel() {
    const { fake, svc } = await setup({ hideLabels: ['Privado'] });
    addLabels(fake, 'Privado', 'Trabajo', 'Otro');
    fake.seed({ id: 'n-secret', type: 'NOTE', parentId: 'root', title: 'Clave del banco', sortValue: '1', timestamps: {}, labelIds: [{ labelId: 'l-privado' }, { labelId: 'l-trabajo' }] });
    fake.seed({ id: 'n-open', type: 'NOTE', parentId: 'root', title: 'Reunión', sortValue: '2', timestamps: {}, labelIds: [{ labelId: 'l-trabajo' }] });
    await svc.refresh(true);
    return { fake, svc };
  }

  it('refuses to delete, merge or rename a label that a hidden note carries, and never names the note', async () => {
    const { fake, svc } = await hiddenWithLabel();
    expect(svc.visible().map((v) => v.title)).toEqual(['Reunión']);
    for (const attempt of [
      svc.deleteLabel('Trabajo', { confirmed: true }),
      svc.deleteLabel('Trabajo', { mergeInto: 'Otro', confirmed: true }),
      svc.manageLabels({ rename: [{ from: 'Trabajo', to: 'Oficina' }] }),
    ]) {
      const err = await failure(attempt);
      expect(err.code).toBe('protected');
      expect(JSON.stringify([err.message, err.data ?? null])).not.toMatch(/Clave del banco|n-secret/);
    }
    expect(labelsOf(fake, 'n-secret').sort()).toEqual(['l-privado', 'l-trabajo']);
    expect(fake.labels.map((l) => l.name).sort()).toEqual(['Otro', 'Privado', 'Trabajo']);
    // A label no hidden note carries is still free.
    expect(await code(svc.deleteLabel('Otro'))).toBe('ok');
  });

  it('does not hand back a note that was created hidden', async () => {
    const { svc } = await setup({ hideLabels: ['Privado'] });
    const r = await svc.create({ kind: 'note', title: 'Secreto', text: 'x', labels: ['Privado'], createMissingLabels: true });
    expect(r.notes).toEqual([]);
    expect(svc.visible()).toEqual([]);
  });

  it('keeps a note hidden later out of the history, and does not undo changes to it', async () => {
    const { fake, svc } = await setup({ hideLabels: ['Privado'] });
    const note = (await svc.create({ kind: 'note', title: 'Diario', text: 'hoy' })).notes[0]!;
    await svc.update([note.id], { title: 'Diario íntimo' });
    // The user hides it in the Keep app.
    addLabels(fake, 'Privado');
    fake.external(note.id, { labelIds: [{ labelId: 'l-privado' }] });
    await svc.refresh(true);
    expect(svc.visible()).toEqual([]);
    const history = await svc.history(10);
    expect(history).toHaveLength(2);
    for (const e of history) {
      expect(e.notes).toEqual([]);
      expect(e.summary).toBe('A change to a note that is hidden from the assistant');
    }
    const err = await failure(svc.undo(history[0]!.id));
    expect(err.code).toBe('protected');
    expect(err.message).not.toMatch(/Diario/);
    expect(fake.get(note.id)?.title).toBe('Diario íntimo');
  });
});

describe('protected notes, the scope label and the label tools', () => {
  it('refuses to rename, merge or delete a label that a protected note carries', async () => {
    const { fake, svc } = await setup({ protectLabels: ['Importante'] });
    const note = (await svc.create({ kind: 'note', title: 'Contrato', labels: ['Importante', 'Legal'], createMissingLabels: true })).notes[0]!;
    await svc.manageLabels({ create: ['Archivo'] });
    const renamed = await failure(svc.manageLabels({ rename: [{ from: 'Legal', to: 'Jurídico' }] }));
    expect(renamed.code).toBe('protected');
    // A protected note is visible, so the error may say which one it is.
    expect(renamed.data?.notes).toEqual([expect.objectContaining({ id: note.id, title: 'Contrato' })]);
    expect(await code(svc.deleteLabel('Legal', { confirmed: true }))).toBe('protected');
    expect(await code(svc.deleteLabel('Legal', { mergeInto: 'Archivo', confirmed: true }))).toBe('protected');
    expect(svc.labels().find((l) => l.name === 'Legal')?.notes).toBe(1);
    expect(labelsOf(fake, note.id)).toHaveLength(2);
  });

  it('lets no other label take the name of a privacy label', async () => {
    const { svc } = await setup({ hideLabels: ['Privado'], protectLabels: ['Importante'], scopeLabel: 'Agente' });
    await svc.manageLabels({ create: ['Varios'] });
    for (const to of ['Privado', 'importante', ' AGENTE ']) expect(await code(svc.manageLabels({ rename: [{ from: 'Varios', to }] }))).toBe('protected');
    expect(svc.labels().map((l) => l.name)).toEqual(['Varios']);
  });

  it('with a scope label, leaves alone the labels of notes outside it', async () => {
    const { fake, svc } = await setup({ scopeLabel: 'Agente' });
    addLabels(fake, 'Casa');
    fake.seed({ id: 'n-out', type: 'NOTE', parentId: 'root', title: 'Ajena', sortValue: '1', timestamps: {}, labelIds: [{ labelId: 'l-casa' }] });
    await svc.refresh(true);
    expect(await code(svc.deleteLabel('Casa', { confirmed: true }))).toBe('protected');
    expect(await code(svc.manageLabels({ rename: [{ from: 'Casa', to: 'Hogar' }] }))).toBe('protected');
    // Its own notes and their labels are its to manage.
    await svc.create({ kind: 'note', title: 'Mía', labels: ['Tareas'], createMissingLabels: true });
    expect(await code(svc.manageLabels({ rename: [{ from: 'Tareas', to: 'Pendientes' }] }))).toBe('ok');
    expect(await code(svc.deleteLabel('Pendientes', { confirmed: true }))).toBe('ok');
  });

  it('does not undo a change on a note protected since', async () => {
    const { fake, svc } = await setup({ protectLabels: ['Importante'] });
    const note = (await svc.create({ kind: 'note', title: 'Borrador', text: 'v1' })).notes[0]!;
    const changed = await svc.update([note.id], { title: 'Final' });
    // The user protects it in the Keep app.
    addLabels(fake, 'Importante');
    fake.external(note.id, { labelIds: [{ labelId: 'l-importante' }] });
    const err = await failure(svc.undo(changed.journalId));
    expect(err.code).toBe('protected');
    expect(svc.resolve(note.id).title).toBe('Final');
  });
});

describe('notes other people can read', () => {
  async function sharedNote(policy: Partial<PolicyOptions> = {}) {
    const { fake, svc } = await setup(policy);
    const note = (await svc.create({ kind: 'note', title: 'Viaje', text: 'pasajes' })).notes[0]!;
    shareWith(fake, note.id, 'Ana@example.com');
    return { fake, svc, note };
  }

  async function sharedList(policy: Partial<PolicyOptions> = {}) {
    const { fake, svc } = await setup(policy);
    const list = (await svc.create({ kind: 'list', title: 'Compras', items: [{ text: 'pan' }, { text: 'leche' }] })).notes[0]!;
    shareWith(fake, list.id, 'ana@example.com');
    return { fake, svc, list };
  }

  it('asks before writing a title or text there, and says who would read it', async () => {
    const { svc, note } = await sharedNote();
    const err = await failure(svc.update([note.id], { text: { mode: 'append', value: 'clave del wifi' } }));
    expect(err.code).toBe('confirm_required');
    expect(err.message).toContain('"Viaje" is shared with Ana@example.com');
    expect(err.data?.preview).toMatchObject({ sharedWith: ['Ana@example.com'] });
    expect(svc.resolve(note.id).text).toBe('pasajes');
    expect(await code(svc.update([note.id], { title: 'Viaje a Chiloé' }))).toBe('confirm_required');
    expect(await code(svc.update([note.id], { text: { mode: 'append', value: 'hotel' } }, { confirmed: true }))).toBe('ok');
    expect(svc.resolve(note.id).text).toBe('pasajes\nhotel');
  });

  it('does not ask for what stays personal: color, pin, archive, labels', async () => {
    const { svc, note } = await sharedNote();
    expect(await code(svc.update([note.id], { color: 'blue', pinned: true }))).toBe('ok');
    expect(await code(svc.update([note.id], { labels: { add: ['Viajes'] }, createMissingLabels: true }))).toBe('ok');
    expect(await code(svc.update([note.id], { archived: true }))).toBe('ok');
  });

  it('asks before adding items to a shared list, but not when nothing new would be added', async () => {
    const { svc, list } = await sharedList();
    const err = await failure(svc.addItems(list.id, [{ text: 'huevos' }]));
    expect(err.code).toBe('confirm_required');
    expect(err.data?.preview).toMatchObject({ add: ['huevos'], sharedWith: ['ana@example.com'] });
    // Already there: nothing reaches anyone.
    expect(await code(svc.addItems(list.id, [{ text: 'Pan' }]))).toBe('ok');
    expect(await code(svc.addItems(list.id, [{ text: 'huevos' }], { confirmed: true }))).toBe('ok');
    expect(svc.resolve(list.id).items.map((i) => i.text)).toEqual(['pan', 'leche', 'huevos']);
  });

  it('asks before new item text, not before checking or removing items', async () => {
    const { svc, list } = await sharedList();
    expect(await code(svc.updateItems(list.id, [{ item: 'pan', checked: true }]))).toBe('ok');
    expect(await code(svc.updateItems(list.id, [{ item: 'leche', text: 'leche sin lactosa' }]))).toBe('confirm_required');
    expect(svc.resolve(list.id).items.map((i) => i.text)).toEqual(['pan', 'leche']);
    expect(await code(svc.removeItems(list.id, { items: ['leche'] }))).toBe('ok');
  });

  it('asks before moving items into a shared list, not before moving them out of one', async () => {
    const { svc, list } = await sharedList();
    const mine = (await svc.create({ kind: 'list', title: 'Privada', items: [{ text: 'regalo de Ana' }] })).notes[0]!;
    const err = await failure(svc.updateItems(mine.id, [{ item: 'regalo de Ana', toList: list.id }]));
    expect(err.code).toBe('confirm_required');
    expect(err.data?.preview).toMatchObject({ moved: ['regalo de Ana'], sharedWith: ['ana@example.com'] });
    expect(svc.resolve(mine.id).items.map((i) => i.text)).toEqual(['regalo de Ana']);
    expect(await code(svc.updateItems(list.id, [{ item: 'pan', toList: mine.id }]))).toBe('ok');
    expect(svc.resolve(mine.id).items.map((i) => i.text)).toEqual(['regalo de Ana', 'pan']);
  });

  it('asks for a note that belongs to someone else', async () => {
    const { fake, svc } = await setup();
    fake.seed({
      id: 'n-foreign',
      type: 'NOTE',
      parentId: 'root',
      title: 'De Ana',
      sortValue: '1',
      timestamps: {},
      roleInfo: [
        { email: 'ana@example.com', role: 'O' },
        { email: 'me@example.com', role: 'W' },
      ],
    });
    await svc.refresh(true);
    expect(await code(svc.update(['n-foreign'], { title: 'Mío ahora' }))).toBe('confirm_required');
  });

  it('does not ask when everyone on the note is trusted, and asks about whoever is not', async () => {
    const trusted = await sharedNote({ trustedPeople: ['ana@example.com'] });
    expect(await code(trusted.svc.update([trusted.note.id], { title: 'Viaje al sur' }))).toBe('ok');

    shareWith(trusted.fake, trusted.note.id, 'ana@example.com', 'beto@example.com');
    const err = await failure(trusted.svc.update([trusted.note.id], { title: 'Viaje al norte' }));
    expect(err.code).toBe('confirm_required');
    expect(err.data?.preview).toMatchObject({ sharedWith: ['beto@example.com'] });
    expect(err.message).not.toContain('ana@example.com');
  });

  it('asks one question when a change needs a yes for two reasons', async () => {
    const { fake, svc } = await setup({ confirm: { notes: 1, itemsRemoved: 10, itemsChecked: 25 } });
    const a = (await svc.create({ kind: 'note', title: 'A', text: '' })).notes[0]!;
    const b = (await svc.create({ kind: 'note', title: 'B', text: '' })).notes[0]!;
    shareWith(fake, b.id, 'ana@example.com');
    const err = await failure(svc.update([a.id, b.id], { text: { mode: 'append', value: 'x' } }));
    expect(err.code).toBe('confirm_required');
    expect(err.message).toMatch(/^This changes 2 notes\. 1 of these notes are shared with other people \(ana@example\.com\)/);
  });
});

describe('a yes counts for the preview it was given for', () => {
  it('makes the change with the fingerprint of the current preview, and asks again when the note moved on', async () => {
    const { fake, svc } = await setup({ confirm: { notes: 10, itemsRemoved: 1, itemsChecked: 25 } });
    const list = (await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a', checked: true }, { text: 'b', checked: true }, { text: 'c' }] })).notes[0]!;
    const ask = await failure(svc.removeItems(list.id, { checked: true }));
    expect(ask.code).toBe('confirm_required');
    expect(ask.data?.preview).toMatchObject({ items: ['a', 'b'] });
    const yes = previewFingerprint(ask.message, ask.data?.preview);

    // Meanwhile "c" is checked on the phone: the same call would now remove three items.
    const c = svc.resolve(list.id).items.find((i) => i.text === 'c')!;
    fake.external(c.id, { checked: true });
    const again = await failure(svc.removeItems(list.id, { checked: true }, { confirmed: yes }));
    expect(again.code).toBe('confirm_required');
    expect(again.data?.preview).toMatchObject({ items: ['a', 'b', 'c'] });
    expect(svc.resolve(list.id).items).toHaveLength(3);

    const done = await svc.removeItems(list.id, { checked: true }, { confirmed: previewFingerprint(again.message, again.data?.preview) });
    expect(done.notes[0]!.items).toEqual([]);
  });

  it('does not take a made-up yes', async () => {
    const { svc } = await setup({ confirm: { notes: 10, itemsRemoved: 1, itemsChecked: 25 } });
    const list = (await svc.create({ kind: 'list', title: 'L', items: [{ text: 'a' }, { text: 'b' }] })).notes[0]!;
    expect(await code(svc.removeItems(list.id, { items: ['a', 'b'] }, { confirmed: 'yes' }))).toBe('confirm_required');
    expect(await code(svc.removeItems(list.id, { items: ['a', 'b'] }, { confirmed: false }))).toBe('confirm_required');
  });
});

describe('a change Keep saved only in part', () => {
  it('is in the journal, says so, and can be undone', async () => {
    const { fake, svc } = await setup();
    const a = (await svc.create({ kind: 'note', title: 'A', text: '' })).notes[0]!;
    const b = (await svc.create({ kind: 'note', title: 'B', text: '' })).notes[0]!;
    fake.refuse.add(b.id);
    const err = await failure(svc.update([a.id, b.id], { color: 'red' }));
    expect(err.code).toBe('not_saved');
    expect(err.message).toMatch(/did not save all of the change \(INVALID\)/);
    expect(err.data?.results).toEqual([{ id: b.id, status: 'INVALID' }]);
    expect(fake.get(a.id)?.color).toBe('RED');
    expect(fake.get(b.id)?.color ?? 'DEFAULT').toBe('DEFAULT');

    const entry = (await svc.history(1))[0]!;
    expect(entry.tool).toBe('keep_update');
    expect(err.data?.journal_id).toBe(entry.id);
    expect(err.message).toContain(`keep_undo with id ${entry.id}`);

    fake.refuse.clear();
    await svc.undo(entry.id);
    expect(fake.get(a.id)?.color ?? 'DEFAULT').toBe('DEFAULT');
  });
});

describe("Keep's version history, page by page", () => {
  it('returns a cursor while there are more versions and none on the last page', async () => {
    const { media, svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Receta', text: 'harina' })).notes[0]!;
    const tiles = Array.from({ length: 5 }, (_, k) => ({ revision: String(9 - k), timestamp: `2026-12-0${5 - k}T10:00:00Z`, contributorIds: ['0'] }));
    media.history.set(`srv-${note.id}`, { page: { revisionTiles: tiles, contributors: [{ id: '0', name: 'Demo' }] }, html: {} });
    const first = await svc.versions(note.id, 2);
    expect(first.versions.map((v) => v.revision)).toEqual(['9', '8']);
    const second = await svc.versions(note.id, 2, first.next);
    expect(second.versions.map((v) => v.revision)).toEqual(['7', '6']);
    const last = await svc.versions(note.id, 2, second.next);
    expect(last.versions.map((v) => v.revision)).toEqual(['5']);
    expect(last.next).toBeUndefined();
  });
});

describe('attachments too large to hand over', () => {
  it('says how large the limit is and where the full file can go', async () => {
    const { fake, media, svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Plano', text: '' })).notes[0]!;
    fake.seed({ id: 'b1', type: 'BLOB', parentId: note.id, serverId: 'srv-b1', timestamps: {}, blob: { type: 'IMAGE', mimetype: 'image/png', is_uploaded: true, media_id: 'm1' } });
    media.files.set('srv-b1', { bytes: Buffer.alloc(3 * 1024 * 1024, 1), mimetype: 'image/png' });
    await svc.refresh(true);
    const err = await failure(svc.attachment(note.id, undefined, 'standard', 1024 * 1024));
    expect(err.code).toBe('limit');
    expect(err.message).toMatch(/larger than 1 MB/);
    expect(err.message).toContain('keep_export');
    expect((await svc.attachment(note.id, undefined, 'standard', 5 * 1024 * 1024)).bytes).toHaveLength(3 * 1024 * 1024);
  });
});
