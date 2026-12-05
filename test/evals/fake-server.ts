// The real MCP server over stdio, backed by the simulated Keep, for evals.
// The simulated server's state lives in a JSON file, saved after every call,
// so the runner can check the result even if the client kills this process.
//
//   node --no-warnings test/evals/fake-server.ts <state.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { describeAuthError } from '../../src/auth/google-auth.ts';
import { AuthError } from '../../src/auth/provider.ts';
import { buildServer, newShared, type AppContext } from '../../src/mcp/server.ts';
import { SyncEngine } from '../../src/protocol/sync.ts';
import { Policy } from '../../src/safety/policy.ts';
import { KeepService } from '../../src/services/keep.ts';
import { newKey } from '../../src/store/crypto.ts';
import { Journal } from '../../src/store/journal.ts';
import { FakeKeep } from '../fake-keep/fake-keep.ts';
import { EVAL_ACCOUNT } from './seed.ts';

const file = process.argv[2]!;
const fake = FakeKeep.fromJSON(JSON.parse(readFileSync(file, 'utf8')));
const changes = fake.changes.bind(fake);
// --revoked: signed in, but Google no longer accepts the saved sign-in (as
// after a password change) until keep_login signs in again.
let revoked = process.argv.includes('--revoked');
fake.changes = async (req) => {
  if (revoked) throw new AuthError(describeAuthError({ Error: 'BadAuthentication' }), 'BadAuthentication');
  const res = await changes(req);
  writeFileSync(file, JSON.stringify(fake.toJSON()));
  return res;
};

const policy = new Policy({ freshSeconds: 0 });
const svc = new KeepService({ email: EVAL_ACCOUNT, engine: new SyncEngine(fake), policy, journal: new Journal(join(dirname(file), 'journal'), EVAL_ACCOUNT, newKey()) });
await svc.init();
// --signed-out: nobody is signed in yet; keep_login's sign-in window is
// simulated and takes 5 s, longer than keep_login's first wait, like a person.
let signedIn = !process.argv.includes('--signed-out');
const app: AppContext = {
  version: 'eval',
  policy,
  service: async () => (signedIn ? svc : undefined),
  signIn: async (email) => {
    await new Promise((r) => setTimeout(r, 5000));
    if (email !== EVAL_ACCOUNT) return { ok: false, message: `Google did not accept the sign-in: that is not the account the user signed in with.` };
    signedIn = true;
    revoked = false;
    return { ok: true, email };
  },
};
const shared = newShared();
serveStdio((ctx) => buildServer(app, shared, ctx.era));
