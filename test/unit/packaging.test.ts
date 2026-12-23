// The distribution files must agree with the code and with each other.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../../src/cli/config.ts';

const json = (file: string) => JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
const pkg = json('package.json');
const manifest = json('manifest.json');
const server = json('server.json');

describe('packaging', () => {
  it('uses one version everywhere', () => {
    expect(manifest.version).toBe(pkg.version);
    expect(server.version).toBe(pkg.version);
    expect(server.packages[0].version).toBe(pkg.version);
  });

  it('names the same server in package.json and server.json', () => {
    expect(server.name).toBe(pkg.mcpName);
    expect(server.packages[0].identifier).toBe(pkg.name);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });

  it('lists every tool in the .mcpb manifest', () => {
    // keep_login is always there, outside the --tools allowlist.
    expect(manifest.tools.map((t: { name: string }) => t.name).sort()).toEqual([...TOOL_NAMES, 'keep_login'].sort());
  });

  it('offers the same settings in the registry entry as in the .mcpb, and only ones the server reads', () => {
    const registry = server.packages[0].environmentVariables.map((e: { name: string }) => e.name);
    for (const name of Object.keys(manifest.server.mcp_config.env)) expect(registry).toContain(name);
    const config = readFileSync(new URL('../../src/cli/config.ts', import.meta.url), 'utf8');
    for (const name of registry) expect(config, name).toContain(`env.${name}`);
  });

  it('explains in the README every setting the .mcpb offers', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    for (const name of Object.keys(manifest.server.mcp_config.env)) expect(readme).toContain(name);
  });

  it('has an up-to-date tool reference in docs/tools.md (npm run docs)', async () => {
    const { renderToolDocs, TOOL_DOCS } = await import('../../scripts/tool-docs.ts');
    expect(readFileSync(TOOL_DOCS, 'utf8')).toBe(await renderToolDocs());
  });

  it('ships the icon everywhere at the size it claims', async () => {
    // A PNG states its width and height in the IHDR chunk, right after the signature.
    const size = (png: Buffer) => {
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
    };
    expect(manifest.icon).toBe('icon.png');
    const build = readFileSync(new URL('../../scripts/build-mcpb.mjs', import.meta.url), 'utf8');
    expect(build).toContain("'assets/icon.png'), join(stage, 'icon.png')");
    expect(size(readFileSync(new URL('../../assets/icon.png', import.meta.url)))).toBe('512x512');

    const [registryIcon] = server.icons;
    expect(registryIcon.src).toBe('https://raw.githubusercontent.com/favodev/superkeep-mcp/main/assets/icon.png');
    expect(registryIcon.sizes).toEqual(['512x512']);

    const { ICON_64 } = await import('../../src/mcp/icon.ts');
    const [prefix, data] = ICON_64.split(',');
    expect(prefix).toBe('data:image/png;base64');
    expect(size(Buffer.from(data!, 'base64'))).toBe('64x64');
  });

  it('maps every .mcpb setting to an environment variable', () => {
    const env = JSON.stringify(manifest.server.mcp_config.env);
    for (const key of Object.keys(manifest.user_config)) expect(env).toContain(`\${user_config.${key}}`);
    expect(manifest.server.entry_point).toBe(pkg.bin['superkeep-mcp']);
  });
});
