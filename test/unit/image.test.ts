import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UserError } from '../../src/services/errors.ts';
import { readImage, sniffImage } from '../../src/services/image.ts';
import { makePng } from '../helpers.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'superkeep-img-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof UserError) return `${err.code}: ${err.message}`;
    throw err;
  }
};

/** A JPEG header: SOI, an APP0 segment, then a baseline frame header (SOF0). */
function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(8)]);
}

function webp(chunk: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): Buffer {
  const b = Buffer.alloc(40);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(32, 4);
  b.write('WEBP', 8, 'ascii');
  b.write(chunk, 12, 'ascii');
  if (chunk === 'VP8 ') {
    b.set([0x9d, 0x01, 0x2a], 23);
    b.writeUInt16LE(width, 26);
    b.writeUInt16LE(height, 28);
  } else if (chunk === 'VP8L') {
    b[20] = 0x2f;
    b.writeUInt32LE(((height - 1) << 14) | (width - 1), 21);
  } else {
    b.writeUIntLE(width - 1, 24, 3);
    b.writeUIntLE(height - 1, 27, 3);
  }
  return b;
}

describe('sniffImage', () => {
  it('recognizes PNG, JPEG, GIF and WebP by their bytes, with their size', () => {
    expect(sniffImage(makePng(64, 48))).toEqual({ mimetype: 'image/png', width: 64, height: 48 });
    expect(sniffImage(jpeg(4032, 3024))).toEqual({ mimetype: 'image/jpeg', width: 4032, height: 3024 });
    const gif = Buffer.from('GIF89a\x40\x01\xf0\x00\x00\x00', 'latin1');
    expect(sniffImage(gif)).toEqual({ mimetype: 'image/gif', width: 320, height: 240 });
    expect(sniffImage(webp('VP8 ', 800, 600))).toEqual({ mimetype: 'image/webp', width: 800, height: 600 });
    expect(sniffImage(webp('VP8L', 1024, 768))).toEqual({ mimetype: 'image/webp', width: 1024, height: 768 });
    expect(sniffImage(webp('VP8X', 3000, 2000))).toEqual({ mimetype: 'image/webp', width: 3000, height: 2000 });
  });

  it('refuses anything else, whatever its name', () => {
    expect(sniffImage(Buffer.from('%PDF-1.7 not an image at all'))).toBeUndefined();
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))).toBeUndefined();
    expect(sniffImage(makePng().subarray(0, 12))).toBeUndefined();
    expect(sniffImage(Buffer.alloc(0))).toBeUndefined();
  });
});

describe('readImage', () => {
  it('reads an image from a full path', async () => {
    const path = join(dir, 'pizarra.png');
    await writeFile(path, makePng(32, 16));
    const image = await readImage(path);
    expect(image).toMatchObject({ mimetype: 'image/png', width: 32, height: 16 });
    expect(image.bytes.equals(makePng(32, 16))).toBe(true);
  });

  it('says what is wrong with the file', async () => {
    expect(await code(readImage('foto.png'))).toMatch(/^invalid: Give the full path/);
    expect(await code(readImage(join(dir, 'missing.png')))).toMatch(/^not_found:/);
    expect(await code(readImage(dir))).toMatch(/^invalid: .* is not a file/);
    const big = join(dir, 'big.png');
    await writeFile(big, makePng(200, 200));
    expect(await code(readImage(big, 100))).toMatch(/^limit: .*up to/);
    const heic = join(dir, 'IMG_0001.HEIC');
    await writeFile(heic, Buffer.from('\x00\x00\x00\x18ftypheic', 'latin1'));
    expect(await code(readImage(heic))).toMatch(/^invalid: Only PNG, JPEG, GIF and WebP .*HEIC photos need converting/);
    const text = join(dir, 'notes.png');
    await writeFile(text, 'just text');
    expect(await code(readImage(text))).toMatch(/^invalid: Only PNG, JPEG, GIF and WebP images can be attached\.$/);
  });
});
