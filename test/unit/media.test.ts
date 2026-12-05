import { describe, expect, it } from 'vitest';
import { detailed } from '../../src/mcp/render.ts';
import { sizedMediaLink } from '../../src/protocol/api.ts';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy } from '../../src/safety/policy.ts';
import { KeepService, type MediaClient } from '../../src/services/keep.ts';
import { synthetic } from '../helpers.ts';

const LINK = 'https://lh3.googleusercontent.com/keep-bbsk/AFgXFlKtoken_-123=s0';

describe('sized media links (Google resizes on its side)', () => {
  it('asks for 1568 px JPEG photos by default and 800 px when small', () => {
    expect(sizedMediaLink(LINK, 'image', 'standard')).toBe('https://lh3.googleusercontent.com/keep-bbsk/AFgXFlKtoken_-123=s1568-rj');
    expect(sizedMediaLink(LINK, 'image', 'small')).toBe('https://lh3.googleusercontent.com/keep-bbsk/AFgXFlKtoken_-123=s800-rj');
    expect(sizedMediaLink('https://lh3.googleusercontent.com/keep-bbsk/AFgXFlKtoken', 'image', 'standard')).toBe('https://lh3.googleusercontent.com/keep-bbsk/AFgXFlKtoken=s1568-rj');
  });

  it('keeps drawings as PNG, and leaves originals, audio and other hosts alone', () => {
    expect(sizedMediaLink(LINK, 'drawing', 'standard')).toBe('https://lh3.googleusercontent.com/keep-bbsk/AFgXFlKtoken_-123=s1568');
    expect(sizedMediaLink(LINK, 'image', 'original')).toBe(LINK);
    const audio = 'https://doc-0s-memento.googleusercontent.com/docs/abc';
    expect(sizedMediaLink(audio, 'audio', 'standard')).toBe(audio);
    expect(sizedMediaLink('https://example.com/a=s0', 'image', 'standard')).toBe('https://example.com/a=s0');
    expect(sizedMediaLink('http://lh3.googleusercontent.com/a=s0', 'image', 'standard')).toBe('http://lh3.googleusercontent.com/a=s0');
    expect(sizedMediaLink('not a url', 'image', 'standard')).toBe('not a url');
  });
});

describe('attachments', () => {
  async function service(failSized = false) {
    const response = synthetic('rich-content').response;
    const engine = new SyncEngine({ changes: async () => structuredClone(response) });
    const asked: string[] = [];
    const media: MediaClient = {
      mediaLink: async () => LINK,
      download: async (link) => {
        asked.push(link);
        if (failSized && link !== LINK) throw new Error('HTTP 400');
        return { bytes: Buffer.from(link === LINK ? 'original' : 'small'), contentType: link.endsWith('-rj') ? 'image/jpeg' : 'image/png' };
      },
    };
    const svc = new KeepService({ email: 'test@example.com', engine, policy: new Policy({ freshSeconds: 0 }), media });
    await svc.init();
    await svc.refresh(true);
    const noteWith = (type: string) => [...svc.views.views.values()].find((v) => v.attachments.some((a) => a.type === type))!.id;
    return { svc, asked, noteWith };
  }

  it('downloads photos resized by Google, as JPEG', async () => {
    const { svc, asked, noteWith } = await service();
    const file = await svc.attachment(noteWith('image'), undefined);
    expect(asked).toEqual([LINK.replace('=s0', '=s1568-rj')]);
    expect(file).toMatchObject({ resized: true, contentType: 'image/jpeg' });
  });

  it('keep_get include: OCR text only when asked, attachments listed without it', async () => {
    const { svc, noteWith } = await service();
    const view = svc.views.views.get(noteWith('image'))!;
    const all = detailed(view, svc);
    expect(all.attachments?.[0]?.ocrText).toContain('presupuesto');
    const noOcr = detailed(view, svc, { include: new Set(['attachments'] as const) });
    expect(noOcr.attachments?.[0]).toMatchObject({ type: 'image' });
    expect(noOcr.attachments?.[0]?.ocrText).toBeUndefined();
    expect(noOcr.text).toBeUndefined();
    const ocrOnly = detailed(view, svc, { include: new Set(['ocr'] as const) });
    expect(ocrOnly.attachments?.[0]?.ocrText).toContain('presupuesto');
    expect(detailed(view, svc, { include: new Set(['text'] as const) }).attachments).toBeUndefined();
  });

  it('falls back to the original when Google will not resize, and never resizes audio or originals', async () => {
    const failing = await service(true);
    const file = await failing.svc.attachment(failing.noteWith('image'), undefined);
    expect(file.resized).toBe(false);
    expect(file.bytes.toString()).toBe('original');

    const { svc, asked, noteWith } = await service();
    await svc.attachment(noteWith('audio'), undefined);
    await svc.attachment(noteWith('image'), undefined, 'original');
    expect(asked).toEqual([LINK, LINK]);
  });
});
