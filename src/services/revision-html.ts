// A past version of a note arrives as the HTML of Keep's own export
// (verified 2026-12-05): one <p> per line of a text note, <h1>/<h2> for
// headings, styled spans for formatting, and nested <ul>/<li> for checklists.
// It has no title, and it does not say which items were checked. This turns
// it into plain text, the same form keep_get shows, so a version can be put
// back with keep_update as it is.

export interface VersionContent {
  kind: 'note' | 'list';
  /** Plain text, one line per paragraph (text notes). */
  text: string;
  /** Items with their nesting (lists). Keep's export does not keep the checked state. */
  items: { text: string; indent: 0 | 1 }[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Inline content of one block: text without tags, line breaks, entities. */
function inline(html: string): string {
  return decodeEntities(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''));
}

export function versionFromHtml(html: string): VersionContent {
  const body = html
    .replace(/^[\s\S]*?<html[^>]*>/i, '')
    .replace(/<\/html>[\s\S]*$/i, '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1>/gi, '');
  if (/<li\b/i.test(body)) {
    const items: VersionContent['items'] = [];
    let depth = 0;
    const re = /<(\/?)(ul|li)\b[^>]*>|<p\b[^>]*>([\s\S]*?)<\/p>/gi;
    for (const m of body.matchAll(re)) {
      if (m[2]?.toLowerCase() === 'ul') depth += m[1] ? -1 : 1;
      else if (m[3] !== undefined) items.push({ text: inline(m[3]).trim(), indent: depth > 1 ? 1 : 0 });
    }
    return { kind: 'list', text: '', items };
  }
  const lines: string[] = [];
  for (const m of body.matchAll(/<(p|h[1-6]|div)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    lines.push(inline(m[2]!));
  }
  if (!lines.length) lines.push(inline(body));
  return { kind: 'note', text: lines.join('\n').replace(/\n+$/, ''), items: [] };
}
