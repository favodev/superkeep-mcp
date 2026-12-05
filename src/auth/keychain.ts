// OS keychain storage (Windows Credential Manager, macOS Keychain, Secret
// Service on Linux) through @napi-rs/keyring. Holds the master token and the
// key that encrypts the local cache. Nothing secret is ever written to disk.
import { Entry, type EntryOptions } from '@napi-rs/keyring';
import { UserError } from '../services/errors.ts';
import { hasSessionBus, passSessionVars } from './session-env.ts';

export const KEYCHAIN_SERVICE = 'superkeep-mcp';

/**
 * Without a Secret Service, the keyring package silently falls back to the
 * kernel keyring, which lives in memory: the sign-in would work, then vanish
 * at the next reboot with no explanation. Requiring the Secret Service makes
 * that case an error that says what to install.
 */
const ENTRY_OPTIONS: EntryOptions = { linux: { store: 'secret-service' } };

const LINUX_NO_DESKTOP =
  "On a server, in WSL or in a container, start a shell with `dbus-run-session -- bash`, unlock GNOME Keyring in it with `echo -n 'a password' | gnome-keyring-daemon --unlock --components=secrets`, and run SuperKeep and the MCP app from that shell.";

function keychainAdvice(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  // No way to the session bus at all: most often an app that filters the environment, not a missing keychain.
  if (platform === 'linux' && !hasSessionBus(env))
    return (
      'SuperKeep cannot reach the keychain: it was started without DBUS_SESSION_BUS_ADDRESS or XDG_RUNTIME_DIR, the variables that lead to the desktop session. ' +
      `${passSessionVars()} ${LINUX_NO_DESKTOP}`
    );
  if (platform === 'linux')
    return (
      'No system keychain is available, and SuperKeep keeps the Google token only in one, never in a file. ' +
      `On a Linux desktop, install and unlock GNOME Keyring or KWallet. ${LINUX_NO_DESKTOP}`
    );
  if (platform === 'darwin') return 'macOS Keychain refused access. Unlock the login keychain (open Keychain Access), then try again.';
  return 'Windows Credential Manager refused access. Sign in to Windows with your own user (not a service account), then try again.';
}

/** The system keychain cannot be used. The message says how to fix it on this platform. */
export class KeychainError extends UserError {
  constructor(cause: unknown, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env) {
    const detail = (cause instanceof Error ? cause.message : String(cause)).replace(/\s+/g, ' ').slice(0, 200);
    super('keychain', `${keychainAdvice(platform, env)} (System message: ${detail})`);
    this.name = 'KeychainError';
  }
}

export interface StoredCredential {
  email: string;
  masterToken: string;
  androidId: string;
  createdAt: string;
}

export interface SecretStore {
  get(account: string): string | null;
  set(account: string, value: string): void;
  delete(account: string): boolean;
}

/** The slice of an Entry the store uses: lets tests stand in for the native module. */
export interface KeychainEntry {
  getPassword(): string | null;
  setPassword(value: string): void;
  deletePassword(): boolean;
}

/**
 * The real OS keychain, under a service name. Every failure of the keychain
 * itself (none installed, locked, access refused) becomes a KeychainError; a
 * missing entry is not a failure.
 */
export function osKeychainFor(service: string, entry: (service: string, account: string) => KeychainEntry = (s, a) => new Entry(s, a, ENTRY_OPTIONS)): SecretStore {
  const guard = <T>(run: () => T): T => {
    try {
      return run();
    } catch (err) {
      throw new KeychainError(err);
    }
  };
  return {
    get: (account) => guard(() => entry(service, account).getPassword() ?? null),
    set: (account, value) => guard(() => entry(service, account).setPassword(value)),
    // Throws when an entry exists but cannot be deleted: signing out must not look done when the token is still there.
    delete: (account) => guard(() => entry(service, account).deletePassword()),
  };
}

export const osKeychain: SecretStore = osKeychainFor(KEYCHAIN_SERVICE);

/** Throws a KeychainError unless the keychain can be read. Call it before a sign-in, so nobody signs in for nothing. */
export function assertKeychain(store: SecretStore): void {
  store.get('superkeep-probe');
}

/** In-memory store for tests. */
export function memorySecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: (a) => map.get(a) ?? null,
    set: (a, v) => void map.set(a, v),
    delete: (a) => map.delete(a),
  };
}

const credentialAccount = (email: string) => email.toLowerCase();
const cacheKeyAccount = (email: string) => `cache-key:${email.toLowerCase()}`;

export function loadCredential(store: SecretStore, email: string): StoredCredential | null {
  const raw = store.get(credentialAccount(email));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredCredential;
    return parsed.masterToken && parsed.androidId ? parsed : null;
  } catch {
    return null;
  }
}

export function saveCredential(store: SecretStore, cred: StoredCredential): void {
  store.set(credentialAccount(cred.email), JSON.stringify(cred));
}

export function deleteCredential(store: SecretStore, email: string): boolean {
  const a = store.delete(credentialAccount(email));
  const b = store.delete(cacheKeyAccount(email));
  return a || b;
}

/** 32-byte cache encryption key for an account, created on first use. */
export function cacheKey(store: SecretStore, email: string, create: () => Buffer): Buffer {
  const existing = store.get(cacheKeyAccount(email));
  if (existing) return Buffer.from(existing, 'base64');
  const key = create();
  store.set(cacheKeyAccount(email), key.toString('base64'));
  return key;
}
