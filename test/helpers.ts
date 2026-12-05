import { readFileSync } from 'node:fs';
import type { ChangesResponse } from '../src/protocol/raw.ts';

export function recorded(name: string): { status: number; request?: unknown; response: ChangesResponse } {
  return JSON.parse(readFileSync(new URL(`./fixtures/recorded/${name}.json`, import.meta.url), 'utf8'));
}

export function synthetic<T = any>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/synthetic/${name}.json`, import.meta.url), 'utf8'));
}
