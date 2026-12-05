// The real system keychain: Windows Credential Manager, macOS Keychain, or the
// Secret Service on Linux. Not part of `npm test`; run with `npm run test:system`.
// Uses its own service name, so it never touches a real SuperKeep sign-in.
//
// SUPERKEEP_EXPECT_NO_KEYCHAIN=1 (Linux without a Secret Service) checks the
// opposite: SuperKeep refuses to fall back to memory and says what to install.
import { describe, expect, it } from 'vitest';
import { assertKeychain, cacheKey, KeychainError, loadCredential, osKeychainFor, saveCredential, deleteCredential } from '../../src/auth/keychain.ts';
import { hasSessionBus } from '../../src/auth/session-env.ts';

const SERVICE = 'superkeep-mcp-system-test';
const noKeychain = process.env.SUPERKEEP_EXPECT_NO_KEYCHAIN === '1';

describe.skipIf(noKeychain)(`system keychain (${process.platform})`, () => {
  it('keeps, replaces and deletes a credential the size of a real one', () => {
    const store = osKeychainFor(SERVICE);
    const email = `system-test-${process.pid}@example.com`;
    const cred = { email, masterToken: `aas_et/${'x'.repeat(220)}`, androidId: '3f2a9c0d1e4b5a67', createdAt: new Date().toISOString() };
    try {
      assertKeychain(store);
      expect(loadCredential(store, email)).toBeNull();
      saveCredential(store, cred);
      expect(loadCredential(store, email)).toEqual(cred);
      saveCredential(store, { ...cred, masterToken: 'aas_et/replaced' });
      expect(loadCredential(store, email)?.masterToken).toBe('aas_et/replaced');

      const key = cacheKey(store, email, () => Buffer.alloc(32, 7));
      expect(cacheKey(store, email, () => Buffer.alloc(32, 9))).toEqual(key);

      expect(deleteCredential(store, email)).toBe(true);
      expect(loadCredential(store, email)).toBeNull();
      expect(deleteCredential(store, email)).toBe(false);
    } finally {
      deleteCredential(store, email);
    }
  });
});

describe.runIf(noKeychain)('no system keychain (Linux without a Secret Service)', () => {
  it('refuses to keep the token in memory and says what to install', () => {
    const store = osKeychainFor(SERVICE);
    expect(() => assertKeychain(store)).toThrow(KeychainError);
    // Without even a way to the session bus, the message starts with the variables to pass.
    expect(() => store.set('x', 'y')).toThrow(hasSessionBus(process.env) ? /GNOME Keyring or KWallet[\s\S]*dbus-run-session/ : /env_vars[\s\S]*dbus-run-session/);
  });
});
