// Wiring for one signed-in account: keychain → token provider → HTTP →
// Keep API → sync engine → encrypted cache and journal → KeepService.
import { createRequire } from 'node:module';
import { cacheKey, loadCredential, osKeychain, type SecretStore } from '../auth/keychain.ts';
import { MasterTokenProvider } from '../auth/provider.ts';
import { KeepApi } from '../protocol/api.ts';
import { Transport } from '../protocol/http.ts';
import { SyncEngine } from '../protocol/sync.ts';
import { Policy, type PolicyOptions } from '../safety/policy.ts';
import { KeepService } from '../services/keep.ts';
import { newKey } from '../store/crypto.ts';
import { Journal } from '../store/journal.ts';
import { accountDir } from '../store/paths.ts';
import { SnapshotStore } from '../store/snapshot.ts';

export const VERSION: string = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;
export const USER_AGENT = `superkeep-mcp/${VERSION} (+https://www.npmjs.com/package/superkeep-mcp)`;

export interface Runtime {
  svc: KeepService;
  api: KeepApi;
  provider: MasterTokenProvider;
  dir: string;
}

/** Builds the service for an account, or undefined when it has no stored credential. */
export async function openAccount(email: string, policy: PolicyOptions | Policy, store: SecretStore = osKeychain): Promise<Runtime | undefined> {
  const cred = loadCredential(store, email);
  if (!cred) return undefined;
  const p = policy instanceof Policy ? policy : new Policy(policy);
  const provider = new MasterTokenProvider(cred, { reload: () => loadCredential(store, cred.email) });
  const api = new KeepApi(new Transport({ userAgent: USER_AGENT }), provider);
  const key = cacheKey(store, cred.email, newKey);
  const dir = accountDir(cred.email);
  const svc = new KeepService({
    email: cred.email,
    engine: new SyncEngine(api),
    policy: p,
    media: api,
    snapshot: new SnapshotStore(dir, cred.email, key),
    journal: new Journal(dir, cred.email, key, { retentionDays: p.opts.journalDays }),
  });
  await svc.init();
  return { svc, api, provider, dir };
}
