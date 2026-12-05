// The keychain store around the native module: failures of the keychain itself
// become a KeychainError that says what to do; a missing entry is not a failure.
// test/system/keychain.test.ts runs the same store against the real keychains.
import { describe, expect, it } from 'vitest';
import { assertKeychain, KeychainError, osKeychainFor, type KeychainEntry } from '../../src/auth/keychain.ts';
import { UserError } from '../../src/services/errors.ts';

const memoryEntries = () => {
  const map = new Map<string, string>();
  return (service: string, account: string): KeychainEntry => ({
    getPassword: () => map.get(`${service}/${account}`) ?? null,
    setPassword: (v) => void map.set(`${service}/${account}`, v),
    deletePassword: () => map.delete(`${service}/${account}`),
  });
};

describe('keychain store', () => {
  it('keeps entries per service, and a missing entry is null, not an error', () => {
    const entries = memoryEntries();
    const a = osKeychainFor('a', entries);
    const b = osKeychainFor('b', entries);
    a.set('me', 'secret');
    expect(a.get('me')).toBe('secret');
    expect(b.get('me')).toBeNull();
    expect(a.delete('me')).toBe(true);
    expect(a.delete('me')).toBe(false);
    expect(() => assertKeychain(a)).not.toThrow();
  });

  it('turns every keychain failure into a KeychainError that keeps the system message', () => {
    const store = osKeychainFor('a', () => {
      throw new Error('Platform secure storage failure: locked');
    });
    for (const use of [() => store.get('me'), () => store.set('me', 'x'), () => store.delete('me'), () => assertKeychain(store)]) {
      let thrown: unknown;
      try {
        use();
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(KeychainError);
      expect(thrown).toBeInstanceOf(UserError);
      expect((thrown as KeychainError).code).toBe('keychain');
      expect((thrown as Error).message).toContain('Platform secure storage failure: locked');
    }
  });

  it('on Linux without a way to the session bus, names the variables to pass before anything to install', () => {
    // How Codex starts a server on Linux: HOME and PATH, nothing from the desktop session.
    const codex = new KeychainError(new Error('Unable to autolaunch a dbus-daemon without a $DISPLAY for X11'), 'linux', { HOME: '/home/me', PATH: '/usr/bin' }).message;
    expect(codex).toContain('started without DBUS_SESSION_BUS_ADDRESS or XDG_RUNTIME_DIR');
    expect(codex).toContain('env_vars = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]');
    expect(codex).toContain('~/.codex/config.toml');
    expect(codex).toContain('dbus-run-session -- bash');
    expect(codex).not.toContain('install and unlock');
    expect(codex).toContain('autolaunch a dbus-daemon');

    for (const env of [{ XDG_RUNTIME_DIR: '/run/user/1000' }, { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' }])
      expect(new KeychainError('x', 'linux', env).message).not.toContain('env_vars');
  });

  it('says what to install or unlock on each platform', () => {
    const linux = new KeychainError(new Error('no Secret Service'), 'linux', { XDG_RUNTIME_DIR: '/run/user/1000' }).message;
    expect(linux).toContain('GNOME Keyring or KWallet');
    expect(linux).toContain('dbus-run-session -- bash');
    expect(linux).toContain('gnome-keyring-daemon --unlock --components=secrets');
    expect(linux).toContain('never in a file');
    expect(new KeychainError('x', 'darwin').message).toContain('Keychain Access');
    expect(new KeychainError('x', 'win32').message).toContain('Credential Manager');
  });
});
