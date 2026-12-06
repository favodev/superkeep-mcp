// Export and backup: notes to files in a local folder, in Markdown (also as
// Obsidian likes it) or JSON, with their attachments. Incremental: a manifest
// in the folder remembers what was written, so the next run only writes what
// changed and downloads only new attachments. Nothing is ever deleted: notes
// that left Keep (or the export) move to `_removed/`, and in a backup every
// file that is about to change is first copied to `_history/`.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { scrubSecrets } from '../auth/secrets.ts';
import type { NoteView } from '../protocol/model.ts';
import type { RawNode } from '../protocol/raw.ts';
import { UserError } from './errors.ts';
import { noteToMarkdown } from './markdown.ts';

export type ExportFormat = 'markdown' | 'obsidian' | 'json';

export interface ExportSource {
  account: string;
  notes: NoteView[];
  /** Raw nodes of a note and its children, for JSON (enough to rebuild it). */
  raw(noteId: string): { note: RawNode | undefined; children: RawNode[] };
  /** Bytes of an attachment at its original size. */
  attachment(noteId: string, attachmentId: string): Promise<{ bytes: Buffer; contentType: string }>;
}

export interface ExportOptions {
  folder: string;
  format: ExportFormat;
  attachments: boolean;
  archived: boolean;
  trashed: boolean;
  /** Backup: copy every file to _history/ before it changes or moves. */
  keepHistory?: boolean;
  /** Stop downloading attachments after this long; the next run continues. */
  attachmentBudgetMs?: number;
  now?: () => number;
}

export interface ExportResult {
  folder: string;
  format: ExportFormat;
  notes: { written: number; unchanged: number; removed: number; total: number };
  attachments: { downloaded: number; failed: number; pending: number };
  failures: string[];
}

interface ManifestNote {
  file: string;
  hash: string;
  attachments: Record<string, string>;
}

interface Manifest {
  superkeep: 1;
  account: string;
  format: ExportFormat;
  updatedAt: string;
  notes: Record<string, ManifestNote>;
}

export const MANIFEST = '.superkeep-export.json';

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'audio/3gpp': '3gp', 'audio/aac': 'aac', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3' };
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** "~" and "~/…" mean the home folder, also where the shell does not expand them (PowerShell, MCP arguments). */
export function expandHome(folder: string, home = homedir()): string {
  if (folder === '~') return home;
  return /^~[\\/]/.test(folder) ? join(home, folder.slice(2)) : folder;
}

/**
 * A path on another machine (\\server\share, //server/share) or a Windows
 * device path (\\.\…, \\?\UNC\…). A path the model chose must not make this
 * computer talk to a server or open a device, so the tools refuse these; the
 * terminal does not. \\?\C:\… is only the long way to write a path on a disk
 * of this computer, so it passes.
 */
export function isNetworkPath(path: string): boolean {
  const p = path.trim();
  return /^[\\/]{2}/.test(p) && !/^[\\/]{2}\?[\\/][a-z]:[\\/]/i.test(p);
}

/** True when the folder already holds an export of this account (so running there again only updates it). */
export async function holdsExport(folder: string, account: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await readFile(join(folder, MANIFEST), 'utf8')) as Partial<Manifest>;
    return manifest.superkeep === 1 && manifest.account?.toLowerCase() === account.toLowerCase();
  } catch {
    return false;
  }
}

/** A file name every OS accepts, from a note title. */
export function safeName(title: string, fallback: string): string {
  const cleaned = title
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 80)
    .trim();
  if (!cleaned || RESERVED.test(cleaned)) return fallback;
  return cleaned;
}

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex').slice(0, 20);

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeAtomic(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

/** A path the manifest may hold: relative, and never leaving the export folder. */
function insideFolder(rel: unknown): boolean {
  if (typeof rel !== 'string' || !rel || isAbsolute(rel) || /^[a-z]:/i.test(rel)) return false;
  return !rel.split(/[\\/]/).some((part) => part === '..' || part === '');
}

/** The folder must be empty, new, or an export of this account in this format. */
async function openManifest(folder: string, account: string, format: ExportFormat): Promise<Manifest> {
  const path = join(folder, MANIFEST);
  let text: string | undefined;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    // no manifest
  }
  if (text !== undefined) {
    let m: Manifest;
    try {
      m = JSON.parse(text) as Manifest;
    } catch {
      throw new UserError('invalid', `${path} is damaged. Export to a new folder.`);
    }
    // Every path in it must stay inside the folder: the export moves and replaces those files.
    const paths = Object.values(m.notes ?? {}).flatMap((n) => [n?.file, ...Object.values(n?.attachments ?? {})]);
    if (!paths.every(insideFolder)) throw new UserError('invalid', `${path} is damaged. Export to a new folder.`);
    if (m.account?.toLowerCase() !== account.toLowerCase()) throw new UserError('invalid', `${folder} holds an export of another account. Choose another folder.`);
    if (m.format !== format) throw new UserError('invalid', `${folder} holds an export in ${m.format} format. Use format "${m.format}" there, or another folder for ${format}.`);
    m.notes ??= {};
    return m;
  }
  let entries: string[] = [];
  try {
    entries = await readdir(folder);
  } catch {
    // a new folder
  }
  if (entries.some((e) => !e.startsWith('.')))
    throw new UserError('invalid', `${folder} already has other files in it. Export to a new folder inside it, such as ${join(folder, 'Keep')}, so nothing of yours is overwritten.`);
  return { superkeep: 1, account, format, updatedAt: '', notes: {} };
}

function section(v: NoteView): string {
  if (v.trashed) return 'Trash';
  if (v.archived) return 'Archive';
  return '';
}

/** Renders one note; attachment links point at the files given. */
function render(v: NoteView, format: ExportFormat, files: Map<string, string>, noteFile: string, raw: ExportSource['raw']): string {
  if (format === 'json') {
    const r = raw(v.id);
    return JSON.stringify({ superkeep: 1, note: { ...v, attachments: v.attachments.map((a) => ({ ...a, file: files.get(a.id) })) }, raw: r }, null, 2) + '\n';
  }
  const md = noteToMarkdown(v, { frontMatter: true, obsidian: format === 'obsidian' });
  const embeds = v.attachments
    .filter((a) => files.has(a.id))
    .map((a) => {
      const target = relative(dirname(noteFile), files.get(a.id)!).split(sep).join('/');
      if (format === 'obsidian') return `![[${target}]]`;
      return a.type === 'audio' ? `[${a.type}](<${target}>)` : `![${a.type}](<${target}>)`;
    });
  return embeds.length ? `${md.trimEnd()}\n\n${embeds.join('\n')}\n` : md;
}

export async function exportNotes(source: ExportSource, opts: ExportOptions): Promise<ExportResult> {
  if (!isAbsolute(opts.folder)) throw new UserError('invalid', `Give the full path of the folder (got "${opts.folder}").`);
  const folder = resolve(opts.folder);
  const now = opts.now ?? Date.now;
  const manifest = await openManifest(folder, source.account, opts.format);
  await mkdir(folder, { recursive: true });
  const stamp = new Date(now()).toISOString().replace(/[:]/g, '-').replace(/\.\d+Z$/, 'Z');
  const result: ExportResult = { folder, format: opts.format, notes: { written: 0, unchanged: 0, removed: 0, total: 0 }, attachments: { downloaded: 0, failed: 0, pending: 0 }, failures: [] };

  /** Before a file of ours changes or moves: copy it to _history/ in a backup. */
  const preserve = async (rel: string) => {
    if (!opts.keepHistory || !(await exists(join(folder, rel)))) return;
    const target = join(folder, '_history', stamp, rel);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(folder, rel), target);
  };

  const wanted = source.notes.filter((v) => (opts.archived || !v.archived || v.trashed) && (opts.trashed || !v.trashed));
  result.notes.total = wanted.length;
  const ext = opts.format === 'json' ? '.json' : '.md';
  const taken = new Set<string>();
  // Names already used by notes that stay keep them, so files do not jump around.
  const keepIds = new Set(wanted.map((v) => v.id));
  for (const [id, entry] of Object.entries(manifest.notes)) if (keepIds.has(id)) taken.add(entry.file.toLowerCase());

  const started = now();
  for (const v of wanted) {
    const old = manifest.notes[v.id];
    const base = safeName(v.title, `Untitled ${v.id.slice(-6)}`);
    const dir = section(v);
    let file = old?.file;
    const expectedDir = dir ? `${dir}/` : '';
    const oldBase = old?.file.split('/').pop()?.replace(/\.(md|json)$/, '');
    if (!file || !file.startsWith(expectedDir) || file.slice(expectedDir.length).includes('/') || (oldBase !== base && !oldBase?.startsWith(`${base} (`))) {
      if (old) taken.delete(old.file.toLowerCase());
      let candidate = `${expectedDir}${base}${ext}`;
      for (let k = 2; taken.has(candidate.toLowerCase()); k++) candidate = `${expectedDir}${base} (${k})${ext}`;
      file = candidate;
    }
    taken.add(file.toLowerCase());

    // Attachments: download the new ones (they never change once uploaded).
    const files = new Map<string, string>();
    const kept: Record<string, string> = {};
    if (opts.attachments) {
      for (const [k, a] of v.attachments.entries()) {
        const known = old?.attachments[a.id];
        if (known && (await exists(join(folder, known)))) {
          files.set(a.id, join(folder, known));
          kept[a.id] = known;
          continue;
        }
        if (opts.attachmentBudgetMs !== undefined && now() - started > opts.attachmentBudgetMs) {
          result.attachments.pending++;
          continue;
        }
        try {
          const got = await source.attachment(v.id, a.id);
          const type = got.contentType.split(';')[0]!.trim();
          const name = `attachments/${base}${v.attachments.length > 1 ? ` ${k + 1}` : ''} ${a.id.slice(-6)}.${EXT[type] ?? (a.type === 'audio' ? 'audio' : 'bin')}`;
          await writeAtomic(join(folder, name), got.bytes);
          files.set(a.id, join(folder, name));
          kept[a.id] = name;
          result.attachments.downloaded++;
        } catch (err) {
          result.attachments.failed++;
          result.failures.push(`${v.title || v.id}: an attachment could not be downloaded (${scrubSecrets(err instanceof Error ? err.message : String(err))})`);
        }
      }
    }

    const content = render(v, opts.format, files, join(folder, file), source.raw);
    const hash = sha(content);
    if (old && old.file === file && old.hash === hash && (await exists(join(folder, file)))) {
      result.notes.unchanged++;
      manifest.notes[v.id] = { ...old, attachments: kept };
      continue;
    }
    if (old && old.file !== file && (await exists(join(folder, old.file)))) {
      await preserve(old.file);
      await rm(join(folder, old.file), { force: true });
    }
    if (old?.file === file) await preserve(file);
    await writeAtomic(join(folder, file), content);
    manifest.notes[v.id] = { file, hash, attachments: kept };
    result.notes.written++;
  }

  // Notes that left Keep, or the export: moved aside, never deleted.
  for (const [id, entry] of Object.entries(manifest.notes)) {
    if (keepIds.has(id)) continue;
    for (const rel of [entry.file, ...Object.values(entry.attachments)]) {
      const from = join(folder, rel);
      if (!(await exists(from))) continue;
      const to = join(folder, '_removed', rel);
      await mkdir(dirname(to), { recursive: true });
      await rename(from, (await exists(to)) ? `${to.slice(0, -extname(to).length)} ${stamp}${extname(to)}` : to);
    }
    delete manifest.notes[id];
    result.notes.removed++;
  }

  manifest.updatedAt = new Date(now()).toISOString();
  await writeAtomic(join(folder, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
  return result;
}
