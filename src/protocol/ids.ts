import { randomBytes, randomInt } from 'node:crypto';

/**
 * Client node id in the format the official web and iOS clients use:
 * "<ms decimal>.<6 digits>.<up to 10 digits>". The server also accepts the
 * gkeepapi format; this one blends in with ids users already have.
 */
export function newNodeId(now = Date.now()): string {
  return `${now}.${String(randomInt(0, 1_000_000)).padStart(6, '0')}.${randomInt(1, 2 ** 32 - 1)}`;
}

/** Label id: "tag.<12 random [a-z0-9]>.<ms hex>". */
export function newLabelId(now = Date.now()): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let rand = '';
  for (let i = 0; i < 12; i++) rand += alphabet[randomInt(alphabet.length)];
  return `tag.${rand}.${now.toString(16)}`;
}

/** Session id sent in every request header: "s--<ms>--<10 digits>". */
export function newSessionId(now = Date.now()): string {
  return `s--${now}--${randomInt(1_000_000_000, 9_999_999_999)}`;
}

/** Device id for the auth endpoint: 16 hex chars, random, stored per account. */
export function newAndroidId(): string {
  return randomBytes(8).toString('hex');
}
