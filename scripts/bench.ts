// Large-account benchmark, all local (simulated Keep, no Google):
//   - full first sync, memory, encrypted cache size, cold start from the cache
//   - what typical requests cost through the MCP layer, in characters and an
//     estimate of tokens (JSON with Spanish text: about 3.2 characters a token)
//
//   node --no-warnings --expose-gc scripts/bench.ts [notes=5000]
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { buildServer, newShared } from '../src/mcp/server.ts';
import { newItem, newLabel, newTopLevel } from '../src/protocol/builders.ts';
import { SyncEngine } from '../src/protocol/sync.ts';
import { keepTime } from '../src/protocol/time.ts';
import { Policy } from '../src/safety/policy.ts';
import { KeepService } from '../src/services/keep.ts';
import { newKey } from '../src/store/crypto.ts';
import { SnapshotStore } from '../src/store/snapshot.ts';
import { FakeKeep } from '../test/fake-keep/fake-keep.ts';

const N = Number(process.argv[2] ?? 5000);
const EMAIL = 'bench@example.com';

// Deterministic, so runs compare.
let seed = 0x9e3779b9;
const rand = () => ((seed ^= seed << 13), (seed ^= seed >>> 17), (seed ^= seed << 5), (seed >>> 0) / 2 ** 32);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const WORDS = (
  'casa trabajo reunión presupuesto compras leche pan huevos receta horno viaje playa montaña libro película serie idea proyecto cliente factura ' +
  'pago luz agua internet médico hora dentista colegio tarea examen auto mecánico revisión regalo cumpleaños navidad vacaciones hotel vuelo ' +
  'pasaje maleta lista pendiente urgente llamar correo enviar revisar comprar arreglar pintar jardín plantas perro gato veterinario gimnasio ' +
  'rutina proteína ensalada pollo arroz tomate cebolla ajo aceite vino cerveza asado amigos familia mamá papá hermano junio julio agosto ' +
  'contraseña wifi banco cuenta transferencia ahorro meta curso inglés guitarra canción concierto entrada museo restaurante café té azúcar'
).split(' ');
const LABELS = ['trabajo', 'Casa', 'Recetas', 'Viajes', 'Salud', 'Finanzas', 'Ideas', 'Libros', 'Películas', 'Compras', 'Colegio', 'Auto', 'Familia', 'Gimnasio', 'Música'];
const COLORS = ['DEFAULT', 'DEFAULT', 'DEFAULT', 'RED', 'ORANGE', 'YELLOW', 'GREEN', 'TEAL', 'BLUE', 'PURPLE', 'PINK', 'GRAY'];
const sentence = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(' ');
function body(): string {
  const r = rand();
  const words = r < 0.7 ? 8 + rand() * 40 : r < 0.95 ? 50 + rand() * 300 : 400 + rand() * 2000;
  const lines: string[] = [];
  for (let left = Math.round(words); left > 0; left -= 12) lines.push(sentence(Math.min(12, left)));
  return lines.join('\n');
}

function seedAccount(): FakeKeep {
  const fake = new FakeKeep();
  const labels = LABELS.map((name) => newLabel(name));
  fake.labels = labels as never;
  fake.labelsV = ++fake.version;
  const trashedAt = keepTime();
  for (let i = 0; i < N; i++) {
    const list = rand() < 0.25;
    const labelIds = rand() < 0.6 ? [...new Set(Array.from({ length: 1 + Math.floor(rand() * 2) }, () => pick(labels).mainId))] : [];
    const note = newTopLevel(list ? 'LIST' : 'NOTE', {
      title: rand() < 0.9 ? sentence(1 + Math.floor(rand() * 4)) : '',
      sortValue: String(1_000_000 + i * 100),
      color: pick(COLORS),
      labelIds,
      pinned: rand() < 0.05,
      archived: rand() < 0.2,
    });
    if (rand() < 0.03) note.timestamps.trashed = trashedAt;
    fake.seed(note);
    if (list) {
      const n = 3 + Math.floor(rand() * 38);
      for (let k = 0; k < n; k++) fake.seed(newItem(note, sentence(1 + Math.floor(rand() * 4)), { sortValue: String(100_000 - k * 100), checked: rand() < 0.3 }));
    } else {
      fake.seed(newItem(note, body(), { sortValue: '10000' }));
    }
  }
  return fake;
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const secs = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
async function folderSize(dir: string): Promise<number> {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) total += (await stat(join(e.parentPath, e.name))).size;
  return total;
}

const t0 = Date.now();
const fake = seedAccount();
// Time spent inside the simulated server, to tell it apart from SuperKeep.
let serverMs = 0;
const serve = fake.changes.bind(fake);
fake.changes = async (req) => {
  const s0 = performance.now();
  try {
    return await serve(req);
  } finally {
    serverMs += performance.now() - s0;
  }
};
const gc = (globalThis as { gc?: () => void }).gc;
console.log(`Account: ${N} notes (25% lists, 20% archived, 3% trashed, 15 labels), generated in ${secs(Date.now() - t0)}`);

const dir = await mkdtemp(join(tmpdir(), 'superkeep-bench-'));
try {
  const key = newKey();
  const policy = new Policy({ freshSeconds: 3600 });
  gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  const svc = new KeepService({ email: EMAIL, engine: new SyncEngine(fake), policy, snapshot: new SnapshotStore(dir, EMAIL, key) });
  await svc.init();
  let t = Date.now();
  await svc.refresh(true);
  const syncMs = Date.now() - t;
  t = Date.now();
  await svc.flush();
  const saveMs = Date.now() - t;
  gc?.();
  const heap = process.memoryUsage().heapUsed - heap0;
  console.log(`First sync: ${secs(syncMs)}, of which ${secs(serverMs)} inside the simulated server (no network); memory kept +${mb(heap)}${gc ? "" : " (run with --expose-gc for an exact figure)"}`);
  console.log(`Encrypted cache: ${mb(await folderSize(dir))} on disk, saved in ${secs(saveMs)}`);

  t = Date.now();
  const cold = new KeepService({ email: EMAIL, engine: new SyncEngine(fake), policy, snapshot: new SnapshotStore(dir, EMAIL, key) });
  await cold.init();
  console.log(`Cold start from the cache: ${secs(Date.now() - t)}, ${cold.views.views.size} notes ready before any network call`);

  // Typical requests through the MCP layer.
  const app = { version: 'bench', policy, service: async () => cold };
  const shared = newShared();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio((ctx) => buildServer(app, shared, ctx.era), { transport: serverSide });
  const client = new Client({ name: 'bench', version: '1.0.0' });
  await client.connect(clientSide);
  const someList = [...cold.views.views.values()].find((v) => v.kind === 'list' && !v.trashed && v.items.length > 20)!;
  const longNote = [...cold.views.views.values()].filter((v) => v.kind === 'note' && !v.trashed).sort((a, b) => b.text.length - a.text.length)[0]!;
  const requests: [string, string, Record<string, unknown>][] = [
    ['overview', 'keep_overview', {}],
    ['search one word', 'keep_search', { query: 'presupuesto' }],
    ['search two words', 'keep_search', { query: 'reunión cliente' }],
    ['search with a typo', 'keep_search', { query: 'presupuseto' }],
    ['search by label', 'keep_search', { labels: ['trabajo'] }],
    ['search lists, 50 results', 'keep_search', { kind: 'list', limit: 50 }],
    ['read a 20+ item list', 'keep_get', { notes: [someList.id] }],
    ['read the longest note', 'keep_get', { notes: [longNote.id] }],
  ];
  console.log('\nRequest                     chars    ~tokens   time');
  for (const [label, name, args] of requests) {
    t = Date.now();
    const r = await client.callTool({ name, arguments: args });
    const ms = Date.now() - t;
    const text = (r.content as { type: string; text?: string }[]).map((c) => c.text ?? '').join('');
    const extra = r.isError ? '  ERROR' : name === 'keep_search' ? `  (${(r.structuredContent as { returned: number; total: number }).returned} of ${(r.structuredContent as { total: number }).total})` : '';
    console.log(`${label.padEnd(26)} ${String(text.length).padStart(7)} ${String(Math.round(text.length / 3.2)).padStart(9)} ${String(ms).padStart(5)} ms${extra}`);
  }
  console.log(`\nLongest note: ${longNote.text.length} characters.`);
  await client.close();
  await handle.close();
} finally {
  await rm(dir, { recursive: true, force: true });
}
