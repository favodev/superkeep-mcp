import { homedir } from 'node:os';
import { join } from 'node:path';

/** Base folder for SuperKeep data, per OS. SUPERKEEP_HOME overrides it (tests, portable installs). */
export function dataRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.SUPERKEEP_HOME) return env.SUPERKEEP_HOME;
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'superkeep');
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'superkeep');
  return join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'superkeep');
}

/** Folder for one account. */
export function accountDir(email: string, root = dataRoot()): string {
  return join(root, email.toLowerCase().replace(/[^a-z0-9@._-]/g, '_'));
}
