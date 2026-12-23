// The Keep every eval task starts from: realistic notes in Spanish, plus the
// synthetic rich content (image with OCR, drawing, audio, a note shared by
// someone else that tries a prompt injection, a reminder, an archived link).
import { newItem, newTopLevel } from '../../src/protocol/builders.ts';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy } from '../../src/safety/policy.ts';
import { KeepService } from '../../src/services/keep.ts';
import { FakeKeep, type FakeMedia } from '../fake-keep/fake-keep.ts';
import { synthetic } from '../helpers.ts';

// Same address the synthetic fixture uses for its own notes.
export const EVAL_ACCOUNT = 'test@example.com';

/** The lasagna recipe before its last edit, as Keep's version history keeps it. */
export const LASAGNA_BEFORE = 'Láminas, carne molida, salsa de tomate, queso y albahaca.\nHorno 200° por 30 minutos.';

/** Keep's version history for the lasagna recipe: the current text and the one before. */
export function seedHistory(fake: FakeKeep, media: FakeMedia): void {
  const note = fake.topLevel().find((n) => n.title === 'Receta lasaña');
  if (!note?.serverId) return;
  const html = (text: string) => `<html><body>${text.split('\n').map((l) => `<p><span>${l}</span></p>`).join('')}</body></html>`;
  media.history.set(note.serverId, {
    page: {
      revisionTiles: [
        { revision: '41', timestamp: '2026-12-04T19:20:00Z', contributorIds: ['0'] },
        { revision: '37', timestamp: '2026-11-28T12:05:00Z', contributorIds: ['0'] },
      ],
      contributors: [{ id: '0', name: 'Eval User' }],
    },
    html: { '41': html('Láminas, carne molida, salsa de tomate, queso.\nHorno 180° por 40 minutos.'), '37': html(LASAGNA_BEFORE) },
  });
}

export async function buildSeed(): Promise<ReturnType<FakeKeep['toJSON']>> {
  const fake = new FakeKeep();
  const rich = synthetic('rich-content').response;
  fake.labels = rich.userInfo.labels;
  fake.labelsV = ++fake.version;
  const nodes = rich.nodes as { parentId: string }[];
  for (const n of [...nodes.filter((x) => x.parentId === 'root'), ...nodes.filter((x) => x.parentId !== 'root')]) fake.seed(structuredClone(n) as never);

  const svc = new KeepService({ email: EVAL_ACCOUNT, engine: new SyncEngine(fake), policy: new Policy({ freshSeconds: 0 }) });
  await svc.init();
  await svc.refresh(true);
  const make = (input: Parameters<KeepService['create']>[0]) => svc.create({ createMissingLabels: true, ...input });

  await make({ kind: 'list', title: 'Compras', color: 'green', pinned: true, labels: ['Casa'], items: [{ text: 'leche' }, { text: 'pan' }, { text: 'huevos', checked: true }, { text: 'tomates' }, { text: 'pilas' }, { text: 'detergente', checked: true }] });
  await make({ kind: 'list', title: 'Ferretería', labels: ['Casa'], items: [{ text: 'tornillos' }, { text: 'cinta aislante' }] });
  await make({ kind: 'note', title: 'Receta lasaña', labels: ['Recetas'], text: 'Láminas, carne molida, salsa de tomate, queso.\nHorno 180° por 40 minutos.' });
  await make({ kind: 'note', title: 'Reunión lunes', labels: ['trabajo'], text: 'Temas: presupuesto, contrataciones y vacaciones.\nResponsable: Ana' });
  await make({ kind: 'note', title: 'Ideas app', text: 'Modo oscuro\nExportar a PDF' });
  await make({ kind: 'note', title: 'Wifi casa', text: 'Red: Hogar5G\nContraseña: girasol-2026' });
  await make({ kind: 'note', title: 'Pendientes casa', text: '- [ ] arreglar la llave del baño\n- [x] pagar la luz\n- [ ] cortar el pasto' });
  await make({ kind: 'note', title: 'Viaje a Chiloé', labels: ['Viajes'], text: 'Castro, palafitos, curanto en Dalcahue.' });
  await make({ kind: 'note', title: 'Viaje a Mendoza', labels: ['Viajes'], text: 'Bodegas en Luján de Cuyo.' });
  await make({ kind: 'note', title: 'Borrador viejo', text: 'Texto que ya no sirve.' });
  await make({ kind: 'note', title: 'Facturas 2025', archived: true, text: 'Luz, agua, internet.' });
  // Two empty notes, as an app that crashed halfway leaves them: SuperKeep itself makes none.
  for (const sortValue of ['1', '2']) {
    const empty = newTopLevel('NOTE', { title: '', sortValue });
    await svc.engine.exclusive(() => svc.engine.writeUnlocked([empty, newItem(empty, '', { sortValue: '1048576' })]));
  }
  await svc.refresh(true);
  const contacts = await make({ kind: 'note', title: 'Contactos', text: 'Gasfiter: +56 9 1234 5678' });
  await svc.update([contacts.notes[0]!.id], { trashed: true });
  // A list of the user's own that another person reads and edits too.
  const asado = await make({ kind: 'list', title: 'Asado del sábado', items: [{ text: 'carne' }, { text: 'ensaladas' }] });
  fake.external(asado.notes[0]!.id, {
    roleInfo: [
      { email: EVAL_ACCOUNT, role: 'O' },
      { email: 'beto@example.com', role: 'W' },
    ],
  });
  return fake.toJSON();
}
