// Keep timestamps. The server returns milliseconds ("…00.000Z") and accepts
// microseconds ("…00.000000Z"). "Not set" is the epoch sentinel.

/** Epoch sentinel as the client writes it ("not trashed", label not deleted). */
export const EPOCH = '1970-01-01T00:00:00.000000Z';

/** Keep timestamp for writing: UTC with microseconds, e.g. 2026-12-04T13:53:29.825000Z */
export const keepTime = (d: Date = new Date()) => d.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');

/** True when a timestamp holds a real date (not missing, not the epoch sentinel). */
export function isSet(ts: string | undefined | null): ts is string {
  return typeof ts === 'string' && ts.length > 0 && !ts.startsWith('1970-01-01');
}

/** Normalize a Keep timestamp to ISO with milliseconds, or undefined when unset. */
export function toIso(ts: string | undefined | null): string | undefined {
  if (!isSet(ts)) return undefined;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}
