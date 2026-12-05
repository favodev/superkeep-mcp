// Which accounts are signed in on this computer (emails only, never secrets).
// The OS keychain cannot list entries, so this small file remembers them.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dataRoot } from '../store/paths.ts';

interface AccountsFile {
  default?: string;
  accounts: string[];
}

const file = (root: string) => join(root, 'accounts.json');

export async function readAccounts(root = dataRoot()): Promise<AccountsFile> {
  try {
    const parsed = JSON.parse(await readFile(file(root), 'utf8')) as AccountsFile;
    return { default: parsed.default, accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [] };
  } catch {
    return { accounts: [] };
  }
}

async function write(root: string, data: AccountsFile) {
  await mkdir(root, { recursive: true });
  const tmp = `${file(root)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(tmp, file(root));
}

export async function addAccount(email: string, root = dataRoot()): Promise<void> {
  const data = await readAccounts(root);
  const e = email.toLowerCase();
  if (!data.accounts.includes(e)) data.accounts.push(e);
  data.default = e;
  await write(root, data);
}

export async function removeAccount(email: string, root = dataRoot()): Promise<void> {
  const data = await readAccounts(root);
  const e = email.toLowerCase();
  data.accounts = data.accounts.filter((a) => a !== e);
  if (data.default === e) data.default = data.accounts[0];
  await write(root, data);
}

/** The account to use: the one asked for, else the default, else the only one. */
export async function pickAccount(wanted: string | undefined, root = dataRoot()): Promise<string | undefined> {
  if (wanted) return wanted.toLowerCase();
  const data = await readAccounts(root);
  return data.default ?? (data.accounts.length === 1 ? data.accounts[0] : undefined);
}
