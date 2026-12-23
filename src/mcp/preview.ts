// The question a person reads in the app's confirmation window: what will
// happen, then the content, in plain lines. The same preview goes to the model
// as data when the app has no such window (see confirm.ts).

const MAX_LINES = 12;
const MAX_CHARS = 160;
/** Longest list a preview carries as data. */
const MAX_LISTED = 50;

const clip = (value: unknown, max = MAX_CHARS) => {
  const text = String(value).replace(/\s*\n\s*/g, ' ⏎ ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** One line per value; never cut in silence. */
function listed(values: unknown[], line: (v: unknown) => string): string[] {
  const shown = values.length > MAX_LINES ? MAX_LINES - 1 : values.length;
  return [...values.slice(0, shown).map(line), ...(shown < values.length ? [`… and ${values.length - shown} more`] : [])];
}

const title = (note: unknown) => `"${clip((note as { title?: string } | undefined)?.title ?? '(untitled)', 80)}"`;

/** How each part of a preview reads. Parts left out here are in the question itself already. */
const PARTS: Record<string, (value: never) => string[]> = {
  undo: (v: string) => [`Undoes: ${clip(v)}`],
  changes: (v: string) => [`Changes: ${clip(v)}`],
  title: (v: string) => [`New title: ${clip(v) || '(none)'}`],
  text: (v: string) => [`Text: ${clip(v, 600)}`],
  find: (v: string) => [`Replaces: ${clip(v, 300)}`],
  replace: (v: string) => [`With: ${clip(v, 300) || '(nothing)'}`],
  newText: (v: string[]) => ['New text:', ...listed(v, (t) => `• ${clip(t)}`)],
  toList: (v: unknown) => [`To the list ${title(v)}:`],
  moved: (v: string[]) => listed(v, (t) => `→ ${clip(t)}`),
  add: (v: string[]) => listed(v, (t) => `+ ${clip(t)}`),
  remove: (v: string[]) => listed(v, (t) => `− ${clip(t)}`),
  check: (v: string[]) => listed(v, (t) => `☑ ${clip(t)}`),
  uncheck: (v: string[]) => listed(v, (t) => `☐ ${clip(t)}`),
  restores: (v: string[]) => ['Puts back:', ...listed(v, (t) => `• ${clip(t)}`)],
  replaces: (v: { now: string; back: string }[]) => {
    const shown = v.slice(0, 5);
    return [...shown.flatMap((r) => [`Now: ${clip(r.now, 300) || '(empty)'}`, `Goes back to: ${clip(r.back, 300) || '(empty)'}`]), ...(shown.length < v.length ? [`… and ${v.length - shown.length} more texts`] : [])];
  },
  labels: (v: string[]) => ['Labels:', ...listed(v, (t) => `• ${clip(t)}`)],
  // One note is named in the question.
  notes: (v: unknown) => (Array.isArray(v) && v.length > 1 ? ['Notes:', ...listed(v, (n) => `• ${title(n)}`)] : Array.isArray(v) && v.length === 1 ? [`Note: ${title(v[0])}`] : []),
  note: (v: unknown) => [`Note: ${title(v)}`],
};

export function previewText(message: string, preview: unknown): string {
  const data = (preview ?? {}) as Record<string, unknown>;
  const blocks: string[] = [];
  for (const [key, render] of Object.entries(PARTS)) if (data[key] !== undefined) blocks.push(...render(data[key] as never));
  return blocks.length ? `${message}\n\n${blocks.join('\n')}` : message;
}

/** The preview as data, with long lists cut and counted, so a big change does not flood the answer. */
export function previewData(preview: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries((preview ?? {}) as Record<string, unknown>)) {
    out[key] = value;
    if (Array.isArray(value) && value.length > MAX_LISTED) {
      out[key] = value.slice(0, MAX_LISTED);
      out[`${key}_total`] = value.length;
    }
  }
  return out;
}
