// Recognizes the images Keep accepts from their first bytes (never from the
// file name) and reads their size, which Keep wants with the upload.
import { open, stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { UserError } from './errors.ts';

export interface ImageFile {
  bytes: Buffer;
  mimetype: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  width: number;
  height: number;
}

/** Enough for any phone photo; Keep re-encodes what it receives anyway. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Type and size of a PNG, JPEG, GIF or WebP; undefined for anything else. */
export function sniffImage(b: Buffer): Omit<ImageFile, 'bytes'> | undefined {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a && b.toString('ascii', 12, 16) === 'IHDR')
    return { mimetype: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && (b.toString('ascii', 0, 6) === 'GIF87a' || b.toString('ascii', 0, 6) === 'GIF89a'))
    return { mimetype: 'image/gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a)
      return { mimetype: 'image/webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L' && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21);
      return { mimetype: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') return { mimetype: 'image/webp', width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    return undefined;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) return jpegSize(b);
  return undefined;
}

/** Walks JPEG markers to the frame header (SOF), which holds the size. */
function jpegSize(b: Buffer): Omit<ImageFile, 'bytes'> | undefined {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = b.readUInt16BE(i + 2);
    // SOF0..SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { mimetype: 'image/jpeg', height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + length;
  }
  return undefined;
}

/** Reads an image from a local path, refusing anything that is not an image Keep takes. */
export async function readImage(path: string, maxBytes = MAX_IMAGE_BYTES): Promise<ImageFile> {
  if (!isAbsolute(path)) throw new UserError('invalid', `Give the full path of the image file (got "${path}").`);
  let size: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new UserError('invalid', `${path} is not a file.`);
    size = info.size;
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('not_found', `Cannot read ${path}: the file does not exist or cannot be opened.`);
  }
  if (size > maxBytes) throw new UserError('limit', `The image is ${(size / 1048576).toFixed(1)} MB; SuperKeep attaches images up to ${maxBytes / 1048576} MB.`);
  const handle = await open(path, 'r');
  let bytes: Buffer;
  try {
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const kind = sniffImage(bytes);
  if (!kind) {
    const ext = extname(path).toLowerCase();
    const hint = ext === '.heic' || ext === '.heif' ? ' HEIC photos need converting to JPEG first.' : '';
    throw new UserError('invalid', `Only PNG, JPEG, GIF and WebP images can be attached.${hint}`);
  }
  if (!kind.width || !kind.height) throw new UserError('invalid', 'The image file is damaged: it has no size.');
  return { bytes, ...kind };
}
