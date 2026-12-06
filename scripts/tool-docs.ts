// Writes docs/tools.md from the tools the server really lists, so the
// reference never drifts from the code. A test fails when it is out of date.
//
//   node --no-warnings scripts/tool-docs.ts
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { buildServer, newShared } from '../src/mcp/server.ts';
import { DEFAULT_TOOLSETS, Policy, type Toolset } from '../src/safety/policy.ts';

export const TOOL_DOCS = fileURLToPath(new URL('../docs/tools.md', import.meta.url));

interface Schema {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  properties?: Record<string, Schema>;
  required?: string[];
  description?: string;
  minimum?: number;
  maximum?: number;
  default?: unknown;
}

interface Tool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Schema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

/** Toolsets that are off by default, and how a user turns each on. */
const OPT_IN: { toolset: Toolset; how: string }[] = [
  { toolset: 'sharing', how: '`--enable sharing` or `SUPERKEEP_SHARING=true`' },
  { toolset: 'danger', how: '`--enable danger` or `SUPERKEEP_DANGER=true`' },
];

async function listTools(extra: Toolset[] = []): Promise<Tool[]> {
  const policy = new Policy({ toolsets: [...DEFAULT_TOOLSETS, ...extra] });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio((ctx) => buildServer({ version: 'docs', policy, service: async () => undefined }, newShared(), ctx.era), { transport: serverSide });
  const client = new Client({ name: 'tool-docs', version: '1.0.0' });
  await client.connect(clientSide);
  try {
    return (await client.listTools()).tools as Tool[];
  } finally {
    await client.close();
    await handle.close();
  }
}

const variants = (s: Schema) => s.anyOf ?? s.oneOf;

function typeOf(s: Schema): string {
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(' | ');
  const alts = variants(s);
  if (alts) return [...new Set(alts.map(typeOf))].join(' | ');
  const type = Array.isArray(s.type) ? s.type.join(' | ') : s.type;
  if (type === 'array') {
    const inner = s.items ? typeOf(s.items) : 'any';
    return inner.includes(' | ') ? `(${inner})[]` : `${inner}[]`;
  }
  if (type === 'integer' || type === 'number') {
    const range = s.minimum !== undefined && s.maximum !== undefined ? ` (${s.minimum}–${s.maximum})` : '';
    return `${type}${range}`;
  }
  return type ?? 'any';
}

const single = (s: Schema): unknown => s.const ?? (s.enum?.length === 1 ? s.enum[0] : undefined);

/**
 * Several object forms told apart by one field (text: {mode: "append", value}
 * or {mode: "edit", find, replace}…) as one object: each field once, saying
 * which forms take it.
 */
function mergeForms(forms: Schema[]): Schema {
  if (forms.length === 1) return forms[0]!;
  const keys = [...new Set(forms.flatMap((f) => Object.keys(f.properties ?? {})))];
  const tag = keys.find((k) => forms.every((f) => f.properties?.[k] && single(f.properties[k]) !== undefined));
  const properties: Record<string, Schema> = {};
  for (const key of keys) {
    const holders = forms.filter((f) => f.properties?.[key]);
    if (key === tag) {
      properties[key] = { enum: forms.map((f) => single(f.properties![key]!)) };
      continue;
    }
    const types = [...new Set(holders.map((f) => typeOf(f.properties![key]!)))];
    const said = holders.map((f) => {
      const desc = f.properties![key]!.description;
      const form = tag ? JSON.stringify(single(f.properties![tag]!)) : '';
      return form && holders.length < forms.length ? `${form}${desc ? `: ${desc}` : ''}` : (desc ?? '');
    });
    properties[key] = { anyOf: types.map((t) => ({ type: t })), description: [...new Set(said.filter(Boolean))].join('; ') };
  }
  const required = keys.filter((k) => forms.every((f) => f.required?.includes(k)));
  return { type: 'object', properties, required };
}

/** Rows for a property and, one or two levels down, the fields of the objects it holds. */
function rows(name: string, s: Schema, required: boolean, depth = 0): string[] {
  const cell = (t: string) => t.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const out = [`| \`${name}\` | ${cell(typeOf(s))} | ${required ? 'yes' : ''} | ${cell(s.description ?? '')} |`];
  if (depth >= 2) return out;
  const holder = s.items ?? s;
  const forms = [holder, ...(variants(holder) ?? [])].filter((x) => x.properties);
  if (!forms.length) return out;
  const merged = mergeForms(forms);
  const prefix = s.items ? `${name}[]` : name;
  for (const [key, sub] of Object.entries(merged.properties!)) out.push(...rows(`${prefix}.${key}`, sub, !!merged.required?.includes(key), depth + 1));
  return out;
}

function section(t: Tool, optIn: string | undefined): string {
  const marks = [
    t.annotations?.readOnlyHint ? 'read-only' : 'changes notes',
    t.annotations?.destructiveHint ? 'can replace or remove content' : '',
    optIn ? `off unless enabled (${optIn})` : '',
  ].filter(Boolean);
  if (t.name === 'keep_login') marks[0] = 'signs in';
  if (t.name === 'keep_export') marks[0] = 'writes files, never changes notes';
  const props = Object.entries(t.inputSchema.properties ?? {});
  const table = props.length
    ? ['| Parameter | Type | Required | Description |', '|---|---|---|---|', ...props.flatMap(([k, s]) => rows(k, s, !!t.inputSchema.required?.includes(k)))].join('\n')
    : 'No parameters.';
  return [`## ${t.name}`, '', `**${t.title ?? t.name}** · ${marks.join(' · ')}`, '', t.description ?? '', '', table].join('\n');
}

export async function renderToolDocs(): Promise<string> {
  const base = new Set((await listTools()).map((t) => t.name));
  const how = new Map<string, string>();
  for (const o of OPT_IN) for (const t of await listTools([o.toolset])) if (!base.has(t.name)) how.set(t.name, o.how);
  const rank = (t: Tool) => (t.name === 'keep_login' ? -1 : base.has(t.name) ? 0 : 1 + OPT_IN.findIndex((o) => o.how === how.get(t.name)));
  // Array.sort is stable: within each group the server's own order stays.
  const all = (await listTools(OPT_IN.map((o) => o.toolset))).sort((a, b) => rank(a) - rank(b));
  const index = all.map((t) => `| [\`${t.name}\`](#${t.name}) | ${t.title ?? ''} |`).join('\n');
  return [
    '# Tool reference',
    '',
    '<!-- Generated by scripts/tool-docs.ts from the tools the server lists. Do not edit by hand: run `npm run docs`. -->',
    '',
    'What each SuperKeep tool does and takes, exactly as AI models see it. Read-only mode (`--read-only`) keeps only the read-only tools, keep_export and keep_login.',
    '',
    '| Tool | Title |',
    '|---|---|',
    index,
    '',
    all.map((t) => section(t, how.get(t.name))).join('\n\n'),
    '',
  ].join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(TOOL_DOCS, await renderToolDocs());
  console.log(`Wrote ${TOOL_DOCS}`);
}
