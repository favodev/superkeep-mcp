// A service on the simulated Keep, with a journal in `dir`.
import { SyncEngine } from '../src/protocol/sync.ts';
import { Policy, type PolicyOptions } from '../src/safety/policy.ts';
import { UserError } from '../src/services/errors.ts';
import { KeepService } from '../src/services/keep.ts';
import { newKey } from '../src/store/crypto.ts';
import { Journal } from '../src/store/journal.ts';
import { FakeKeep } from './fake-keep/fake-keep.ts';

export async function openFake(dir: string, policy: Partial<PolicyOptions> = {}, fake = new FakeKeep()) {
  const journal = new Journal(dir, 'me@example.com', newKey());
  const svc = new KeepService({ email: 'me@example.com', engine: new SyncEngine(fake), policy: new Policy({ freshSeconds: 0, ...policy }), journal });
  await svc.init();
  await svc.refresh(true);
  return { fake, svc, journal };
}

/** The code of the error a call fails with, or "ok". */
export const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof UserError ? e.code : Promise.reject(e)));

/** A list as text: "a", ">b" for an item nested under it. */
export const shape = (v: { items: { text: string; indent: number }[] }) => v.items.map((i) => '>'.repeat(i.indent) + i.text);

/** The error a call fails with. */
export async function failure(p: Promise<unknown>): Promise<UserError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof UserError) return err;
    throw err;
  }
  throw new Error('it did not fail');
}
