// Contract tests: a real MCP client talks to the server over an in-memory
// transport, in both protocol eras, with the simulated Keep behind it.
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KeychainError } from '../../src/auth/keychain.ts';
import { AuthError } from '../../src/auth/provider.ts';
import type { SignInOutcome } from '../../src/mcp/login.ts';
import { buildServer, newShared, type AppContext } from '../../src/mcp/server.ts';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy, type PolicyOptions } from '../../src/safety/policy.ts';
import { KeepService } from '../../src/services/keep.ts';
import { newKey } from '../../src/store/crypto.ts';
import { Journal } from '../../src/store/journal.ts';
import { FakeKeep, FakeMedia } from '../fake-keep/fake-keep.ts';
import { makePng } from '../helpers.ts';

let dir: string;
const closers: (() => Promise<void>)[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'superkeep-mcp-'));
});
afterEach(async () => {
  for (const c of closers.splice(0)) await c().catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

type Era = 'legacy' | 'modern';

interface Options {
  era?: Era;
  elicit?: 'accept' | 'decline' | undefined;
  policy?: Partial<PolicyOptions>;
  signedIn?: boolean;
  /** keep_login's browser sign-in; it may call signIn() of the result to flip the account on. */
  signIn?: (email: string, signal: AbortSignal, flip: () => void) => Promise<SignInOutcome>;
  /** The service cannot be opened, e.g. the keychain cannot be read. */
  serviceError?: Error;
}

async function connect(opts: Options = {}) {
  const fake = new FakeKeep();
  const policy = new Policy({ freshSeconds: 0, ...opts.policy });
  const media = new FakeMedia(fake);
  const svc = new KeepService({ email: 'me@example.com', engine: new SyncEngine(fake), policy, media, journal: new Journal(dir, 'me@example.com', newKey()) });
  await svc.init();
  let signedIn = opts.signedIn ?? true;
  const service = async () => {
    if (opts.serviceError) throw opts.serviceError;
    return signedIn ? svc : undefined;
  };
  const app: AppContext = { version: '0.0.0-test', policy, service, loginWaitMs: { opened: 30, waiting: 300 } };
  const signInWith = opts.signIn;
  if (signInWith) app.signIn = (email, signal) => signInWith(email, signal, () => (signedIn = true));
  const shared = newShared();

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio((ctx) => buildServer(app, shared, ctx.era), { transport: serverSide });
  const elicited: string[] = [];
  const client = new Client(
    { name: 'contract-test', version: '1.0.0' },
    {
      capabilities: opts.elicit ? { elicitation: { form: {} } } : {},
      versionNegotiation: { mode: opts.era === 'modern' ? { pin: '2026-07-28' } : 'legacy' },
    },
  );
  if (opts.elicit) {
    client.setRequestHandler('elicitation/create', async (req) => {
      elicited.push(req.params.message);
      return opts.elicit === 'accept' ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
    });
  }
  await client.connect(clientSide);
  closers.push(() => client.close(), () => handle.close());

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text?: string }[]).find((c) => c.type === 'text')?.text ?? '';
    return { isError: !!r.isError, text, data: r.structuredContent as Record<string, any> };
  };
  return { fake, media, svc, client, call, elicited, signIn: () => (signedIn = true) };
}

const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort();

describe.each(['legacy', 'modern'] as const)('MCP surface (%s era)', (era) => {
  it('lists the 16 default tools and keep_login with titles, annotations and output schemas', async () => {
    const { client } = await connect({ era });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'keep_add_items',
      'keep_attach_image',
      'keep_create',
      'keep_delete_label',
      'keep_export',
      'keep_get',
      'keep_get_attachment',
      'keep_history',
      'keep_login',
      'keep_manage_labels',
      'keep_overview',
      'keep_remove_items',
      'keep_search',
      'keep_undo',
      'keep_update',
      'keep_update_items',
      'keep_versions',
    ]);
    for (const t of tools) {
      expect(t.title, t.name).toBeTruthy();
      expect(t.outputSchema, t.name).toBeTruthy();
      expect(t.annotations?.readOnlyHint, t.name).toBeTypeOf('boolean');
      expect(t.name.length).toBeLessThanOrEqual(64);
    }
    expect(client.getInstructions()).toContain('keep_overview');
    expect(client.getServerVersion()?.icons?.[0]?.src).toMatch(/^data:image\/png;base64,/);
  });

  it('creates, finds, reads and edits a note end to end', async () => {
    const { call } = await connect({ era });
    const created = await call('keep_create', { title: 'Compras', items: ['leche', 'pan', { text: 'integral', indent: true }] });
    expect(created.isError).toBe(false);
    expect(created.data.status).toBe('done');
    const id = created.data.notes[0].id;

    const found = await call('keep_search', { query: 'compras' });
    expect(found.data.total).toBe(1);
    expect(found.data.results[0].excerpt).toContain('leche');

    const got = await call('keep_get', { notes: ['Compras'] });
    expect(got.data.notes[0].items.map((i: any) => i.text)).toEqual(['leche', 'pan', 'integral']);
    expect(got.data.notes[0].items[2].indent).toBe(1);
    const basics = await call('keep_get', { notes: [id], include: ['links'] });
    expect(basics.data.notes[0]).toMatchObject({ id, title: 'Compras', kind: 'list' });
    expect(basics.data.notes[0].items).toBeUndefined();
    expect((await call('keep_get', { notes: [id], include: ['everything'] })).isError).toBe(true);

    const added = await call('keep_add_items', { note: id, items: ['huevos', 'leche'] });
    expect(added.data.details).toEqual({ added: ['huevos'], reopened: [], skipped: ['leche'] });

    const checked = await call('keep_update_items', { note: id, changes: [{ item: 'pan', checked: true }] });
    expect(checked.data.notes[0].items.filter((i: any) => i.checked).map((i: any) => i.text)).toEqual(['pan', 'integral']);
  });

  it('returns actionable errors: unknown labels and ambiguous titles', async () => {
    const { call } = await connect({ era });
    const bad = await call('keep_create', { title: 'x', labels: ['nope'] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/^not_found: .*create_missing_labels/);
    await call('keep_create', { title: 'Idea A' });
    await call('keep_create', { title: 'Idea B' });
    const amb = await call('keep_get', { notes: ['Idea'] });
    expect(amb.data.notes).toEqual([]);
    expect(amb.data.errors[0].code).toBe('ambiguous');
    expect(amb.data.errors[0].candidates).toHaveLength(2);
  });

  it('says which values are valid when an argument has the wrong shape', async () => {
    const { call } = await connect({ era });
    const list = await call('keep_create', { title: 'Compras', items: ['leche'] });
    const message = async (name: string, args: Record<string, unknown>) => {
      try {
        const r = await call(name, args);
        expect(r.isError).toBe(true);
        return r.text;
      } catch (err) {
        return (err as Error).message;
      }
    };
    // A model once sent the value JSON-encoded a second time.
    expect(await message('keep_add_items', { note: list.data.notes[0].id, items: ['pan'], position: '"bottom"' })).toContain('{"after": item}');
    expect(await message('keep_update', { notes: ['Compras'], text: { mode: 'add', value: 'x' } })).toContain('"mode": "edit"');
  });

  it('keeps a typical search under 5,000 tokens', async () => {
    const { call } = await connect({ era });
    const long = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(80);
    for (let k = 0; k < 30; k++) await call('keep_create', { title: `Proyecto ${k}`, text: long, labels: ['trabajo'], create_missing_labels: true });
    for (let k = 0; k < 10; k++) await call('keep_create', { title: `Lista ${k}`, items: Array.from({ length: 40 }, (_, i) => `ítem número ${i} con algo de texto`) });
    const r = await call('keep_search', { query: 'proyecto' });
    expect(r.data.returned).toBe(20);
    expect(r.text.length / 4).toBeLessThan(5000);
    const all = await call('keep_search', {});
    expect(all.text.length / 4).toBeLessThan(5000);
  });

  it('pages search results with an opaque cursor', async () => {
    const { call } = await connect({ era });
    for (let k = 0; k < 5; k++) await call('keep_create', { title: `Nota ${k}` });
    const first = await call('keep_search', { limit: 2 });
    expect(first.data.total).toBe(5);
    expect(first.data.returned).toBe(2);
    const second = await call('keep_search', { cursor: first.data.next_cursor, limit: 2 });
    const third = await call('keep_search', { cursor: second.data.next_cursor, limit: 2 });
    expect(third.data.returned).toBe(1);
    expect(third.data.next_cursor).toBeUndefined();
    const seen = [...first.data.results, ...second.data.results, ...third.data.results].map((r: any) => r.id);
    expect(new Set(seen).size).toBe(5);
    expect((await call('keep_search', { cursor: 'cur_forged' })).isError).toBe(true);
  });

  it('asks for a confirm_token when the client has no elicitation, and binds it to the arguments', async () => {
    const { call } = await connect({ era, policy: { confirm: { notes: 10, itemsRemoved: 1, itemsChecked: 25 } } });
    const { data } = await call('keep_create', { title: 'L', items: [{ text: 'a', checked: true }, { text: 'b', checked: true }, 'c'] });
    const note = data.notes[0].id;

    const pending = await call('keep_remove_items', { note, checked: true });
    expect(pending.isError).toBe(false);
    expect(pending.data.status).toBe('confirmation_required');
    expect(pending.data.preview.items).toEqual(['a', 'b']);
    const token = pending.data.confirm_token;

    const other = await call('keep_remove_items', { note, items: ['c', 'a'], confirm_token: token });
    expect(other.isError).toBe(true);
    const again = await call('keep_remove_items', { note, checked: true });
    const done = await call('keep_remove_items', { note, checked: true, confirm_token: again.data.confirm_token });
    expect(done.data.status).toBe('done');
    expect(done.data.notes[0].items.map((i: any) => i.text)).toEqual(['c']);
    const reused = await call('keep_remove_items', { note, checked: true, confirm_token: again.data.confirm_token });
    expect(reused.isError).toBe(true);
  });

  it('asks the user through elicitation when the client supports it', async () => {
    const { call, elicited } = await connect({ era, elicit: 'accept' });
    await call('keep_create', { title: 'x', labels: ['Viejo'], create_missing_labels: true });
    await call('keep_manage_labels', { create: ['Nuevo'] });
    const r = await call('keep_delete_label', { name: 'Viejo', merge_into: 'Nuevo' });
    expect(elicited).toHaveLength(1);
    expect(elicited[0]).toContain('Viejo');
    expect(r.data.status).toBe('done');
    const labels = await call('keep_manage_labels');
    expect(labels.data.labels).toEqual([{ name: 'Nuevo', notes: 1 }]);
  });

  it('changes nothing when the user declines', async () => {
    const { call } = await connect({ era, elicit: 'decline' });
    await call('keep_create', { title: 'x', labels: ['Viejo'], create_missing_labels: true });
    const r = await call('keep_delete_label', { name: 'Viejo' });
    expect(r.data.status).toBe('cancelled');
    expect((await call('keep_manage_labels')).data.labels).toEqual([{ name: 'Viejo', notes: 1 }]);
  });

  it('undoes through keep_history and keep_undo', async () => {
    const { call } = await connect({ era });
    const { data } = await call('keep_create', { title: 'Antes' });
    await call('keep_update', { notes: [data.notes[0].id], title: 'Después', color: 'red' });
    const history = await call('keep_history');
    expect(history.data.entries.map((e: any) => e.tool)).toEqual(['keep_update', 'keep_create']);
    const undone = await call('keep_undo');
    expect(undone.data.notes[0]).toMatchObject({ title: 'Antes', color: 'default' });
  });

  it('serves notes as keep:// resources', async () => {
    const { call, client } = await connect({ era });
    const { data } = await call('keep_create', { title: 'Receta', text: 'Harina y agua', labels: ['Cocina'], create_missing_labels: true });
    const note = await client.readResource({ uri: `keep://note/${data.notes[0].id}` });
    expect((note.contents[0] as { text: string }).text).toContain('# Receta\n\nHarina y agua');
    const label = await client.readResource({ uri: 'keep://label/Cocina' });
    expect((label.contents[0] as { text: string }).text).toContain(`keep://note/${data.notes[0].id}`);
    const overview = await client.readResource({ uri: 'keep://overview' });
    expect(JSON.parse((overview.contents[0] as { text: string }).text).totals.notes).toBe(1);
  });
});

describe('images, versions, export and sharing over MCP', () => {
  it('attaches an image file by its full path, and explains a wrong path', async () => {
    const { call, media } = await connect();
    const { data } = await call('keep_create', { title: 'Pizarra', text: 'reunión' });
    const path = join(dir, 'pizarra.png');
    await writeFile(path, makePng(40, 30));
    const done = await call('keep_attach_image', { note: data.notes[0].id, path });
    expect(done.data).toMatchObject({ status: 'done', summary: 'Attached an image to "Pizarra"', details: { type: 'image/png', width: 40, height: 30 } });
    expect(done.data.notes[0].attachments).toHaveLength(1);
    expect(media.uploads).toHaveLength(1);

    const relative = await call('keep_attach_image', { note: data.notes[0].id, path: 'pizarra.png' });
    expect(relative.isError).toBe(true);
    expect(relative.text).toMatch(/^invalid: Give the full path/);
  });

  it("lists a note's versions and reads one", async () => {
    const { call, media } = await connect();
    const { data } = await call('keep_create', { title: 'Receta', text: 'harina' });
    const id = data.notes[0].id;
    media.history.set(`srv-${id}`, { page: { revisionTiles: [{ revision: '3', timestamp: '2026-12-05T10:00:00Z', contributorIds: ['0'] }], contributors: [{ id: '0', name: 'Demo' }] }, html: { '3': '<p>harina</p><p>sal</p>' } });
    const list = await call('keep_versions', { note: id });
    expect(list.data).toEqual({ note_id: id, title: 'Receta', versions: [{ revision: '3', at: '2026-12-05T10:00:00Z', by: ['Demo'] }] });
    const one = await call('keep_versions', { note: id, revision: '3' });
    expect(one.data).toEqual({ note_id: id, title: 'Receta', revision: '3', kind: 'note', text: 'harina\nsal' });
  });

  it('exports to a folder, then only what changed, and works in read-only mode', async () => {
    const { call } = await connect();
    await call('keep_create', { title: 'Uno', text: 'a' });
    await call('keep_create', { title: 'Dos', items: ['x'] });
    const folder = join(dir, 'Keep export');
    const first = await call('keep_export', { folder, format: 'obsidian' });
    expect(first.data).toMatchObject({ folder, format: 'obsidian', notes: { written: 2, unchanged: 0, removed: 0, total: 2 }, attachments: { downloaded: 0, failed: 0, pending: 0 } });
    expect((await readdir(folder)).sort()).toEqual(['.superkeep-export.json', 'Dos.md', 'Uno.md']);
    expect((await call('keep_export', { folder, format: 'obsidian' })).data.notes).toMatchObject({ written: 0, unchanged: 2 });
    const wrong = await call('keep_export', { folder, format: 'json' });
    expect(wrong.text).toMatch(/^invalid: .*holds an export in obsidian format/);

    const readOnly = await connect({ policy: { readOnly: true } });
    readOnly.fake.seed({ id: 'n-ro', type: 'NOTE', parentId: 'root', title: 'Solo lectura', timestamps: { created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z' } });
    expect((await readOnly.call('keep_export', { folder: join(dir, 'ro') })).data.notes.written).toBe(1);
  });

  it('shares only after the user agrees, with a token bound to the people', async () => {
    const { call, fake } = await connect({ policy: { toolsets: ['core', 'write', 'history', 'sharing'] } });
    const { data } = await call('keep_create', { title: 'Viaje', text: 'pasajes' });
    const note = data.notes[0].id;
    const pending = await call('keep_share', { note, add: ['ana@example.com'] });
    expect(pending.data.status).toBe('confirmation_required');
    expect(pending.data.summary).toContain('Google emails them');
    const other = await call('keep_share', { note, add: ['eve@example.com'], confirm_token: pending.data.confirm_token });
    expect(other.isError).toBe(true);
    expect(fake.get(note)?.roleInfo ?? []).toEqual([]);

    const again = await call('keep_share', { note, add: ['ana@example.com'] });
    const done = await call('keep_share', { note, add: ['ana@example.com'], confirm_token: again.data.confirm_token });
    expect(done.data.status).toBe('done');
    expect(done.data.notes[0].collaborators.map((c: { email: string }) => c.email)).toEqual(['me@example.com', 'ana@example.com']);
  });
});

describe('MCP policy surface', () => {
  it('adds the danger tools only when enabled', async () => {
    const { client, call } = await connect({ policy: { toolsets: ['core', 'write', 'lists', 'labels', 'history', 'danger'] } });
    expect(await names(client)).toContain('keep_delete_permanently');
    const { data } = await call('keep_create', { title: 'bye' });
    const pending = await call('keep_delete_permanently', { notes: [data.notes[0].id] });
    expect(pending.data.status).toBe('confirmation_required');
  });

  it('exposes only tools that read or export in read-only mode', async () => {
    const { client } = await connect({ policy: { readOnly: true, toolsets: ['core', 'write', 'history', 'export', 'sharing', 'danger'] } });
    expect(await names(client)).toEqual(['keep_export', 'keep_get', 'keep_get_attachment', 'keep_history', 'keep_login', 'keep_overview', 'keep_search', 'keep_versions']);
  });

  it('adds keep_share only when sharing is enabled', async () => {
    expect(await names((await connect()).client)).not.toContain('keep_share');
    const { client } = await connect({ policy: { toolsets: ['core', 'sharing'] } });
    expect(await names(client)).toContain('keep_share');
  });

  it('lists every tool before sign-in too, and never changes the list (clients that ignore list_changed)', async () => {
    const signedInNames = await names((await connect()).client);
    const { client, call, signIn } = await connect({ signedIn: false });
    const listed = await names(client);
    expect(listed).toEqual(signedInNames);
    expect(listed).toContain('keep_login');

    const early = await call('keep_overview');
    expect(early.isError).toBe(true);
    expect(early.text).toMatch(/^not_signed_in: Google Keep is not connected yet\. Call keep_login/);
    const login = await call('keep_login');
    expect(login.data.signedIn).toBe(false);
    expect(login.text).toContain('npx superkeep-mcp login');

    signIn();
    const after = await call('keep_overview');
    expect(after.isError).toBe(false);
    expect(after.data.totals).toBeDefined();
    expect((await call('keep_login')).data).toMatchObject({ signedIn: true, account: 'me@example.com' });
    expect(await names(client)).toEqual(listed);
  });

  it('signs in from the chat: asks for the email, opens the window, waits, then the tools work', async () => {
    const opened: string[] = [];
    let finish: () => void = () => {};
    const { client, call } = await connect({
      signedIn: false,
      signIn: (email, _signal, flip) => {
        opened.push(email);
        return new Promise((resolve) => (finish = () => (flip(), resolve({ ok: true, email }))));
      },
    });
    const ask = await call('keep_login');
    expect(ask.data.signedIn).toBe(false);
    expect(ask.text).toMatch(/Ask the user which Google account[\s\S]*Never ask for their password/);
    expect(opened).toEqual([]);

    const first = await call('keep_login', { email: ' Me@Example.com ' });
    expect(first.data).toMatchObject({ signedIn: false, waiting: true, account: 'me@example.com' });
    expect(first.text).toContain('window opened');
    const again = await call('keep_login', {});
    expect(again.data).toMatchObject({ waiting: true });
    expect(again.text).toContain('Still waiting');
    expect(opened).toEqual(['me@example.com']);

    finish();
    const done = await call('keep_login');
    expect(done.data).toMatchObject({ signedIn: true, account: 'me@example.com' });
    expect((await call('keep_search', { query: 'leche' })).isError).toBe(false);
    expect(await names(client)).toContain('keep_login');
  });

  it('reports a failed sign-in and opens a new window on the next call', async () => {
    const opened: string[] = [];
    const { call } = await connect({
      signedIn: false,
      signIn: async (email) => (opened.push(email), { ok: false, message: 'The window was closed before the sign-in finished.' }),
    });
    const failed = await call('keep_login', { email: 'me@example.com' });
    expect(failed.data).toMatchObject({ signedIn: false, account: 'me@example.com' });
    expect(failed.text).toMatch(/closed before the sign-in finished[\s\S]*login --manual/);
    await call('keep_login', { email: 'me@example.com' });
    expect(opened).toHaveLength(2);
    expect((await call('keep_login', { email: 'not-an-email' })).isError).toBe(true);
  });

  it('signs in again from the chat when Google stops accepting the saved sign-in', async () => {
    let revoked = false;
    const opened: string[] = [];
    let finish: () => void = () => {};
    const { fake, call } = await connect({
      signIn: (email) => {
        opened.push(email);
        return new Promise((resolve) => (finish = () => ((revoked = false), resolve({ ok: true, email }))));
      },
    });
    const changes = fake.changes.bind(fake);
    fake.changes = async (req) => {
      if (revoked) throw new AuthError('Google rejected the credential (BadAuthentication): it was revoked, has expired or was already used.', 'BadAuthentication');
      return changes(req);
    };
    const check = await call('keep_login');
    expect(check.data).toMatchObject({ signedIn: true, account: 'me@example.com' });
    expect(check.text).toContain('connected as me@example.com');
    expect(opened).toEqual([]);
    await call('keep_create', { title: 'antes' });

    fake.failNext = new Error('network down');
    const offline = await call('keep_login');
    expect(offline.data).toMatchObject({ signedIn: true });
    expect(offline.text).toContain('could not be reached');
    expect(opened).toEqual([]);

    revoked = true;
    const write = await call('keep_create', { title: 'x' });
    expect(write.isError).toBe(true);
    expect(write.text).toMatch(/^auth: .*BadAuthentication.*Call keep_login, without an email, to sign in again as the same account/);
    const read = await call('keep_search', { query: 'antes' });
    expect(read.data.total).toBe(1);
    expect(read.data.sync_warning).toMatch(/no longer accepts the saved sign-in.*keep_login/);

    // A model that guesses another email still reconnects the account in use.
    const first = await call('keep_login', { email: 'guessed@example.com' });
    expect(first.data).toMatchObject({ signedIn: false, waiting: true, account: 'me@example.com' });
    expect(first.text).toContain('no longer accepts the saved sign-in, so a browser window opened');
    expect(first.text).toContain('sign in as me@example.com');
    expect(opened).toEqual(['me@example.com']);

    finish();
    const done = await call('keep_login');
    expect(done.data).toMatchObject({ signedIn: true, account: 'me@example.com' });
    expect(done.text).toContain('Signed in again');
    expect((await call('keep_create', { title: 'después' })).isError).toBe(false);
    expect((await call('keep_search', { query: 'antes' })).data.sync_warning).toBeUndefined();
  });

  it('opens no window for another email while connected, and says so when Google still refuses after signing in again', async () => {
    let finish: () => void = () => {};
    const opened: string[] = [];
    const { fake, call } = await connect({
      signIn: (email) => (opened.push(email), new Promise((resolve) => (finish = () => resolve({ ok: true, email })))),
    });
    const changes = fake.changes.bind(fake);
    let blocked = false;
    fake.changes = async (req) => {
      if (blocked) throw new AuthError('Google rejected the credential (BadAuthentication).', 'BadAuthentication');
      return changes(req);
    };

    const other = await call('keep_login', { email: 'other@example.com' });
    expect(other.data).toMatchObject({ signedIn: true, account: 'me@example.com' });
    expect(other.text).toContain('connected as me@example.com, not other@example.com');
    expect(other.text).toContain('npx superkeep-mcp login --email other@example.com');
    expect(opened).toEqual([]);

    blocked = true;
    await call('keep_login');
    finish();
    const still = await call('keep_login');
    expect(still.data).toMatchObject({ signedIn: false, account: 'me@example.com' });
    expect(still.text).toMatch(/still refuses access[\s\S]*Do not open another window/);
    expect(opened).toEqual(['me@example.com']);
  });

  it('says what to fix when the keychain cannot be read, and opens no window for it', async () => {
    const broken = new KeychainError(new Error('locked'), 'linux', { XDG_RUNTIME_DIR: '/run/user/1000' });
    const opened: string[] = [];
    const { call } = await connect({ serviceError: broken, signIn: async (email) => (opened.push(email), { ok: true, email }) });
    for (const name of ['keep_login', 'keep_search']) {
      const r = await call(name, name === 'keep_search' ? { query: 'x' } : {});
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toMatch(/^keychain: No system keychain is available/);
    }
    expect(opened).toEqual([]);

    // A sign-in that finds no keychain says that another window will not help.
    const first = await connect({ signedIn: false, signIn: async () => ({ ok: false, retry: false, message: broken.message }) });
    const told = await first.call('keep_login', { email: 'me@example.com' });
    expect(told.data).toMatchObject({ signedIn: false });
    expect(told.text).toContain('another sign-in window cannot help');
    expect(told.text).not.toContain('login --manual');
  });
});
