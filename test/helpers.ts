import { readFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import type { ChangesResponse } from '../src/protocol/raw.ts';

export function recorded(name: string): { status: number; request?: unknown; response: ChangesResponse } {
  return JSON.parse(readFileSync(new URL(`./fixtures/recorded/${name}.json`, import.meta.url), 'utf8'));
}

export function synthetic<T = any>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/synthetic/${name}.json`, import.meta.url), 'utf8'));
}

/** A real, valid PNG of the given size (a gradient), for upload tests. */
export function makePng(w = 64, h = 48): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([(60 + x * 2) & 255, (200 - y * 2) & 255, 180], y * (w * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
