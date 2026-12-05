// Builds build/superkeep-mcp-<version>.mcpb for Claude Desktop: the server
// bundled into one file (fewer files start faster, above all on Windows, where
// every new file is scanned on first use), the keychain binary for every
// desktop platform (npm only installs the one for the machine that builds),
// and the licenses of what the bundle includes.
//
//   npm run mcpb
import { execSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const stage = join(root, 'build', 'mcpb');
const run = (cmd, cwd = root) => execSync(cmd, { cwd, stdio: 'inherit' });

const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const keyring = JSON.parse(await readFile(join(root, 'node_modules/@napi-rs/keyring/package.json'), 'utf8'));
const PLATFORMS = ['win32-x64-msvc', 'win32-arm64-msvc', 'darwin-x64', 'darwin-arm64', 'linux-x64-gnu', 'linux-arm64-gnu'];

await rm(stage, { recursive: true, force: true });
await mkdir(stage, { recursive: true });

// One file at the path the manifest names. The keychain is native code, so it stays a package.
const { metafile } = await build({
  entryPoints: [join(root, 'src/cli/main.ts')],
  outfile: join(stage, 'dist/cli/main.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['@napi-rs/keyring'],
  // Bundled CommonJS code calls require(); ESM has none, so give it one.
  banner: { js: "import { createRequire as __superkeepRequire } from 'node:module';\nconst require = __superkeepRequire(import.meta.url);" },
  metafile: true,
  logLevel: 'warning',
});

// The licenses of every package inside the bundle.
const bundled = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const parts = input.split(/[\\/]/);
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) continue;
  bundled.add(parts.slice(at + 1, parts[at + 1].startsWith('@') ? at + 3 : at + 2).join('/'));
}
const notices = [];
for (const name of [...bundled].sort()) {
  const dir = join(root, 'node_modules', name);
  const meta = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const file = (await readdir(dir)).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
  const text = file ? await readFile(join(dir, file), 'utf8') : `License: ${meta.license ?? 'see the package'}`;
  notices.push(`${name}@${meta.version}\n${'-'.repeat(name.length + meta.version.length + 1)}\n${text.trim()}\n`);
}
await writeFile(join(stage, 'THIRD_PARTY_LICENSES.txt'), `SuperKeep includes these packages.\n\n${notices.join('\n')}`);

for (const f of ['manifest.json', 'LICENSE', 'README.md', 'PRIVACY.md']) await cp(join(root, f), join(stage, f));
await cp(join(root, 'assets/icon.png'), join(stage, 'icon.png'));
// The bundle reads its version from here; the only dependency left is the keychain.
const { devDependencies, scripts, dependencies, files, ...runtimePkg } = pkg;
await writeFile(join(stage, 'package.json'), JSON.stringify({ ...runtimePkg, dependencies: { '@napi-rs/keyring': keyring.version } }, null, 2));

const binaries = PLATFORMS.map((p) => `@napi-rs/keyring-${p}@${keyring.version}`).join(' ');
run(`npm install --omit=dev --ignore-scripts --no-audit --no-fund --no-package-lock`, stage);
run(`npm install --no-save --force --ignore-scripts --no-audit --no-fund --no-package-lock ${binaries}`, stage);

const out = join(root, 'build', `superkeep-mcp-${pkg.version}.mcpb`);
run(`npx -y @anthropic-ai/mcpb@2.1.2 pack "${stage}" "${out}"`);
console.log(`\nBuilt ${out} (${bundled.size} packages bundled into dist/cli/main.js)`);
