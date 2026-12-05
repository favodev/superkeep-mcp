import { describe, expect, it } from 'vitest';
import { decodeEntities, versionFromHtml } from '../../src/services/revision-html.ts';

// Shaped like Keep's export of one version (verified 2026-12-05), with demo text.
const page = (body: string) =>
  `<html><head><meta charset="utf-8"><style>p{margin:0} .x{font-weight:400}</style><title>ignored</title></head><body>${body}</body></html>`;

describe('versionFromHtml', () => {
  it('turns a text note into plain lines, as keep_get shows it', () => {
    const html = page(
      '<p><span style="font-weight:400">Primera línea &amp; algo</span></p>' +
        '<p><span style="font-weight:700">Segunda</span><span> en negrita</span></p>' +
        '<h1><span>Un título</span></h1>' +
        '<p><span>con<br>salto</span></p>' +
        '<p></p>' +
        '<p><span>it&#39;s &lt;fin&gt;&nbsp;&#x2713;</span></p>',
    );
    expect(versionFromHtml(html)).toEqual({ kind: 'note', text: "Primera línea & algo\nSegunda en negrita\nUn título\ncon\nsalto\n\nit's <fin> ✓", items: [] });
  });

  it('turns a checklist into items with their nesting (Keep does not export checked state)', () => {
    const html = page('<ul><li><p><span>leche</span></p></li><li><p><span>pan</span></p><ul><li><p><span>integral</span></p></li></ul></li><li><p>huevos</p></li></ul>');
    expect(versionFromHtml(html)).toEqual({
      kind: 'list',
      text: '',
      items: [
        { text: 'leche', indent: 0 },
        { text: 'pan', indent: 0 },
        { text: 'integral', indent: 1 },
        { text: 'huevos', indent: 0 },
      ],
    });
  });

  it('never shows the page styles, and copes with an empty version', () => {
    expect(versionFromHtml(page(''))).toEqual({ kind: 'note', text: '', items: [] });
    expect(versionFromHtml('plain text only')).toEqual({ kind: 'note', text: 'plain text only', items: [] });
  });

  it('decodes entities and leaves unknown ones alone', () => {
    expect(decodeEntities('&amp;&quot;&apos;&#233;&#xE9;&bogus;&#0;')).toBe('&"\'éé&bogus;&#0;');
  });
});
