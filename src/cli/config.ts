// Options for `serve`, from flags or environment variables (the .mcpb
// manifest and most MCP clients pass settings as env). Flags win.
import { parseArgs } from 'node:util';
import { TOOLSETS, DEFAULT_TOOLSETS, defaultPolicy, type PolicyOptions, type Toolset } from '../safety/policy.ts';

export const TOOL_NAMES = [
  'keep_overview',
  'keep_search',
  'keep_get',
  'keep_get_attachment',
  'keep_attach_image',
  'keep_create',
  'keep_update',
  'keep_add_items',
  'keep_update_items',
  'keep_remove_items',
  'keep_manage_labels',
  'keep_delete_label',
  'keep_history',
  'keep_undo',
  'keep_versions',
  'keep_export',
  'keep_share',
  'keep_delete_permanently',
  'keep_empty_trash',
] as const;

export interface ServeConfig {
  account: string | undefined;
  policy: PolicyOptions;
  tools: string[] | undefined;
}

export class ConfigError extends Error {}

const list = (values: (string | undefined)[]): string[] =>
  values
    .flatMap((v) => (v ?? '').split(','))
    .map((s) => s.trim())
    .filter(Boolean);

const truthy = (v: string | undefined) => !!v && /^(1|true|yes|on)$/i.test(v.trim());

function int(name: string, v: string | undefined, min: number, max: number): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

export const SERVE_OPTIONS = {
  account: { type: 'string' },
  'read-only': { type: 'boolean' },
  toolsets: { type: 'string', multiple: true },
  enable: { type: 'string', multiple: true },
  tools: { type: 'string', multiple: true },
  'scope-label': { type: 'string' },
  'protect-label': { type: 'string', multiple: true },
  'hide-label': { type: 'string', multiple: true },
  'foreign-notes': { type: 'string' },
  'trust-people': { type: 'string', multiple: true },
  'strict-confirm': { type: 'boolean' },
  'confirm-threshold': { type: 'string' },
  'max-batch': { type: 'string' },
  'journal-days': { type: 'string' },
} as const;

export function parseServe(argv: string[], env: NodeJS.ProcessEnv = process.env): ServeConfig {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: SERVE_OPTIONS, allowPositionals: false, strict: true }));
  } catch (err) {
    throw new ConfigError((err as Error).message);
  }
  const base = defaultPolicy();

  const toolsetNames = values.toolsets ? list(values.toolsets) : env.SUPERKEEP_TOOLSETS ? list([env.SUPERKEEP_TOOLSETS]) : [...DEFAULT_TOOLSETS];
  const enable = values.enable ? list(values.enable) : list([env.SUPERKEEP_ENABLE]);
  // Booleans for settings screens that cannot write a list (.mcpb user_config).
  if (truthy(env.SUPERKEEP_DANGER)) enable.push('danger');
  if (truthy(env.SUPERKEEP_SHARING)) enable.push('sharing');
  const all = [...new Set([...toolsetNames, ...enable])];
  const unknown = all.filter((t) => !(TOOLSETS as readonly string[]).includes(t));
  if (unknown.length) throw new ConfigError(`Unknown toolset ${unknown.join(', ')}. Use: ${TOOLSETS.join(', ')}.`);

  const tools = values.tools ? list(values.tools) : env.SUPERKEEP_TOOLS ? list([env.SUPERKEEP_TOOLS]) : undefined;
  const badTools = tools?.filter((t) => !(TOOL_NAMES as readonly string[]).includes(t)) ?? [];
  if (badTools.length) throw new ConfigError(`Unknown tool ${badTools.join(', ')}.`);

  const foreign = values['foreign-notes'] ?? (env.SUPERKEEP_FOREIGN_NOTES || (truthy(env.SUPERKEEP_HIDE_SHARED) ? 'hide' : 'mark'));
  if (foreign !== 'mark' && foreign !== 'hide') throw new ConfigError('--foreign-notes must be "mark" or "hide".');

  const trusted = values['trust-people'] ? list(values['trust-people']) : list([env.SUPERKEEP_TRUSTED_PEOPLE]);
  const notEmails = trusted.filter((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  if (notEmails.length) throw new ConfigError(`--trust-people takes email addresses (got ${notEmails.join(', ')}).`);

  const threshold = int('--confirm-threshold', values['confirm-threshold'] ?? env.SUPERKEEP_CONFIRM_THRESHOLD, 1, 1000);
  const policy: PolicyOptions = {
    ...base,
    readOnly: values['read-only'] ?? truthy(env.SUPERKEEP_READ_ONLY),
    toolsets: all as Toolset[],
    scopeLabel: values['scope-label'] ?? (env.SUPERKEEP_SCOPE_LABEL || undefined),
    protectLabels: values['protect-label'] ? list(values['protect-label']) : list([env.SUPERKEEP_PROTECT_LABELS]),
    hideLabels: values['hide-label'] ? list(values['hide-label']) : list([env.SUPERKEEP_HIDE_LABELS]),
    foreignNotes: foreign,
    trustedPeople: trusted.map((e) => e.toLowerCase()),
    strictConfirm: values['strict-confirm'] ?? truthy(env.SUPERKEEP_STRICT_CONFIRM),
    confirm: threshold ? { notes: threshold, itemsRemoved: threshold, itemsChecked: Math.max(threshold, base.confirm.itemsChecked) } : base.confirm,
    maxBatch: int('--max-batch', values['max-batch'] ?? env.SUPERKEEP_MAX_BATCH, 1, 500) ?? base.maxBatch,
    journalDays: int('--journal-days', values['journal-days'] ?? env.SUPERKEEP_JOURNAL_DAYS, 1, 365) ?? base.journalDays,
  };
  return { account: values.account ?? (env.SUPERKEEP_ACCOUNT || undefined), policy, tools };
}
