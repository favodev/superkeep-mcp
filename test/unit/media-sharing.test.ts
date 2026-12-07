// Images, Keep's version history and sharing, through the service, against
// the simulated Keep.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { patch } from '../../src/protocol/builders.ts';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy, type PolicyOptions } from '../../src/safety/policy.ts';
import { UserError } from '../../src/services/errors.ts';
import type { ImageFile } from '../../src/services/image.ts';
import { KeepService } from '../../src/services/keep.ts';
import { newKey } from '../../src/store/crypto.ts';
import { Journal } from '../../src/store/journal.ts';
import { FakeKeep, FakeMedia } from '../fake-keep/fake-keep.ts';
import { makePng } from '../helpers.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'superkeep-media-'));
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

const png = (): ImageFile => ({ bytes: makePng(64, 48), mimetype: 'image/png', width: 64, height: 48 });

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof UserError) return err.code;
    throw err;
  }
};

const blobs = (fake: FakeKeep, noteId: string) => [...fake.store.values()].filter((s) => !s.tombstone && s.node.type === 'BLOB' && s.node.parentId === noteId).map((s) => s.node);

describe('attaching images', () => {
  it('creates the attachment, uploads the bytes, journals it, and undo removes it', async () => {
    const { fake, media, svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Pizarra', text: 'reunión' })).notes[0]!;
    const r = await svc.attachImage(note.id, png());
    expect(r.summary).toBe('Attached an image to "Pizarra"');
    expect(r.details).toMatchObject({ type: 'image/png', width: 64, height: 48 });
    expect(media.uploads).toEqual([expect.objectContaining({ noteServerId: `srv-${note.id}`, mimetype: 'image/png', bytes: makePng(64, 48).length })]);
    expect(r.notes[0]!.attachments).toEqual([expect.objectContaining({ id: r.details!.attachment, type: 'image', mimeType: 'image/png', width: 64, height: 48 })]);
    expect(blobs(fake, note.id)[0]!.blob).toMatchObject({ type: 'IMAGE', is_uploaded: true });

    expect((await svc.history(1))[0]).toMatchObject({ tool: 'keep_attach_image', notes: [note.id] });
    const undone = await svc.undo();
    expect(undone.summary).toBe('Undid: Attached an image to "Pizarra"');
    expect(blobs(fake, note.id)).toEqual([]);
    expect(fake.get(note.id)?.title).toBe('Pizarra');
  });

  it('removes the empty attachment again when the upload fails, so no broken image stays', async () => {
    const { fake, media, svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Pizarra', text: '' })).notes[0]!;
    media.failUpload = new Error('HTTP 500');
    expect(await code(svc.attachImage(note.id, png()))).toBe('not_saved');
    expect(blobs(fake, note.id)).toEqual([]);
    expect((await svc.history(1))[0]?.tool).toBe('keep_create');
  });

  it('asks first on a shared note, and refuses notes in the trash or protected', async () => {
    const { fake, svc } = await setup({ protectLabels: ['Importante'] });
    const shared = (await svc.create({ kind: 'note', title: 'Compartida', text: '' })).notes[0]!;
    fake.external(shared.id, { roleInfo: [{ email: 'me@example.com', role: 'O' }, { email: 'ana@example.com', role: 'W' }] });
    expect(await code(svc.attachImage(shared.id, png()))).toBe('confirm_required');
    expect(blobs(fake, shared.id)).toEqual([]);
    expect(await code(svc.attachImage(shared.id, png(), { confirmed: true }))).toBe('ok');

    const trashed = (await svc.create({ kind: 'note', title: 'Vieja', text: '' })).notes[0]!;
    await svc.update([trashed.id], { trashed: true });
    expect(await code(svc.attachImage(trashed.id, png()))).toBe('invalid');

    const kept = (await svc.create({ kind: 'note', title: 'Clave', text: '', labels: ['Importante'], createMissingLabels: true })).notes[0]!;
    expect(await code(svc.attachImage(kept.id, png()))).toBe('protected');
  });

  it('is not offered in read-only mode', async () => {
    const { svc } = await setup({ readOnly: true });
    expect(await code(svc.attachImage('anything', png()))).toBe('read_only');
  });
});

describe("Keep's version history", () => {
  it('lists versions with who made them, and reads one as plain text', async () => {
    const { media, svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Receta', text: 'harina' })).notes[0]!;
    media.history.set(`srv-${note.id}`, {
      page: {
        revisionTiles: [
          { revision: 12 as unknown as string, timestamp: '2026-12-05T10:00:00Z', contributorIds: ['0'] },
          { revision: '7', timestamp: '2026-12-01T09:00:00Z', contributorIds: ['0', '1'] },
        ],
        contributors: [{ id: '0', name: 'Demo Owner' }, { id: '1', name: 'Demo Friend' }],
      },
      html: { '7': '<html><body><p><span>harina</span></p><p><span style="font-weight:700">azúcar</span></p></body></html>' },
    });
    const list = await svc.versions(note.id);
    expect(list.versions).toEqual([
      { revision: '12', at: '2026-12-05T10:00:00Z', by: ['Demo Owner'] },
      { revision: '7', at: '2026-12-01T09:00:00Z', by: ['Demo Owner', 'Demo Friend'] },
    ]);
    expect(list.next).toBeUndefined();
    expect((await svc.versions(note.id, 1)).next).toBe('12');
    expect(await code(svc.versions(note.id, 1, 'page-2'))).toBe('invalid');

    const v = await svc.version(note.id, '7');
    expect(v.content).toEqual({ kind: 'note', text: 'harina\nazúcar', items: [] });
    expect(await code(svc.version(note.id, '7; drop'))).toBe('invalid');
  });

  it('says when versions are not available', async () => {
    const fake = new FakeKeep();
    const svc = new KeepService({ email: 'me@example.com', engine: new SyncEngine(fake), policy: new Policy({ freshSeconds: 0 }) });
    await svc.init();
    await svc.refresh(true);
    const note = (await svc.create({ kind: 'note', title: 'x', text: 'y' })).notes[0]!;
    expect(await code(svc.versions(note.id))).toBe('unsupported');
    expect(await code(svc.attachImage(note.id, png()))).toBe('unsupported');
  });
});

describe('sharing', () => {
  it('always asks first, then shares; undo stops sharing with that person only', async () => {
    const { fake, svc } = await setup();
    const note = (await svc.create({ kind: 'list', title: 'Viaje', items: [{ text: 'pasajes' }] })).notes[0]!;
    expect(await code(svc.share(note.id, { add: ['Ana@Example.com'] }))).toBe('confirm_required');
    expect(fake.get(note.id)?.roleInfo ?? []).toEqual([]);

    const r = await svc.share(note.id, { add: ['Ana@Example.com'] }, { confirmed: true });
    expect(r.summary).toBe('Share with ana@example.com: "Viaje"');
    expect(r.warnings).toEqual([]);
    expect(r.notes[0]!.collaborators).toEqual([
      { email: 'me@example.com', role: 'owner' },
      { email: 'ana@example.com', role: 'writer' },
    ]);
    const sent = fake.requests.flatMap((q) => q.nodes ?? []).filter((n) => n.shareRequests);
    expect(sent.map((n) => n.shareRequests)).toEqual([[{ email: 'ana@example.com', type: 'WR' }]]);

    // Someone else joins from another device; undo must leave them alone.
    fake.external(note.id, { roleInfo: [...fake.get(note.id)!.roleInfo!, { email: 'luis@example.com', role: 'W' }] });
    await svc.refresh(true);
    await svc.undo();
    const requests = fake.requests.flatMap((q) => q.nodes ?? []).filter((n) => n.shareRequests).map((n) => n.shareRequests);
    expect(requests).toEqual([[{ email: 'ana@example.com', type: 'WR' }], [{ email: 'ana@example.com', type: 'RM' }]]);
    expect(fake.get(note.id)!.roleInfo!.map((x) => x.email)).toEqual(['me@example.com', 'luis@example.com']);
  });

  it('undo of a removal invites the person again, asking first, and only while sharing is on', async () => {
    const off = await setup();
    const kept = (await off.svc.create({ kind: 'note', title: 'Notas', text: '' })).notes[0]!;
    off.fake.external(kept.id, { roleInfo: [{ email: 'me@example.com', role: 'O' }, { email: 'ana@example.com', role: 'W' }] });
    await off.svc.share(kept.id, { remove: ['ana@example.com'] }, { confirmed: true });
    const refused = await code(off.svc.undo(undefined, { confirmed: true }));
    expect(refused).toBe('unsupported');
    expect(off.fake.get(kept.id)!.roleInfo).toEqual([]);

    await rm(dir, { recursive: true, force: true });
    const { fake, svc } = await setup({ toolsets: ['core', 'write', 'history', 'sharing'] });
    const note = (await svc.create({ kind: 'note', title: 'Notas', text: '' })).notes[0]!;
    fake.external(note.id, { roleInfo: [{ email: 'me@example.com', role: 'O' }, { email: 'ana@example.com', role: 'W' }] });
    await svc.share(note.id, { remove: ['ana@example.com'] }, { confirmed: true });
    expect(fake.get(note.id)!.roleInfo).toEqual([]);
    let asked: UserError | undefined;
    try {
      await svc.undo();
    } catch (err) {
      asked = err as UserError;
    }
    expect(asked?.code).toBe('confirm_required');
    expect(asked?.message).toContain('This invites ana@example.com to "Notas" again');
    expect(asked?.data?.preview).toMatchObject({ invite: ['ana@example.com'] });
    expect(fake.get(note.id)!.roleInfo).toEqual([]);
    await svc.undo(undefined, { confirmed: true });
    expect(fake.get(note.id)!.roleInfo!.map((x) => x.email)).toEqual(['me@example.com', 'ana@example.com']);
  });

  it('refuses what cannot work and skips what is already so', async () => {
    const { fake, svc } = await setup();
    const note = (await svc.create({ kind: 'note', title: 'Notas', text: '' })).notes[0]!;
    expect(await code(svc.share(note.id, {}))).toBe('invalid');
    expect(await code(svc.share(note.id, { add: ['not-an-email'] }))).toBe('invalid');
    expect(await code(svc.share(note.id, { add: ['me@example.com'] }))).toBe('invalid');
    expect(await code(svc.share(note.id, { add: ['a@example.com'], remove: ['a@example.com'] }))).toBe('invalid');

    fake.external(note.id, { roleInfo: [{ email: 'boss@example.com', role: 'O' }, { email: 'me@example.com', role: 'W' }] });
    await svc.refresh(true);
    expect(await code(svc.share(note.id, { remove: ['boss@example.com'] }, { confirmed: true }))).toBe('invalid');
    const nothing = await svc.share(note.id, { remove: ['nobody@example.com'] });
    expect(nothing.summary).toBe('Nothing to change: nobody@example.com did not have it');
    expect(nothing.journalId).toBeUndefined();
  });

  it('never sends a share request twice, even if Keep echoes one back', () => {
    const echoed = { id: 'n1', type: 'NOTE', parentId: 'root', shareRequests: [{ email: 'ana@example.com', type: 'WR' as const }] };
    expect(patch(echoed, { color: 'RED' }).shareRequests).toBeUndefined();
    expect(patch(echoed, { shareRequests: [{ email: 'b@example.com', type: 'RM' }] }).shareRequests).toEqual([{ email: 'b@example.com', type: 'RM' }]);
  });
});
