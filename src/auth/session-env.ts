// Some MCP apps start servers with only a few environment variables. Codex,
// for one, passes HOME, PATH and a handful more, but on Linux none of the ones
// that reach the desktop session: the session bus (the keychain lives behind
// it) and the display (the sign-in window opens on it). Without them both
// fail, so the errors name the variables and how to pass them.

/** What the keychain and the sign-in window need on Linux, in the order a config lists them. */
export const LINUX_SESSION_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;

/** The session bus can be found: through its address, or the runtime folder that holds it. */
export const hasSessionBus = (env: NodeJS.ProcessEnv): boolean => !!(env.DBUS_SESSION_BUS_ADDRESS || env.XDG_RUNTIME_DIR);

/** A window can be shown: X11 or Wayland. */
export const hasDisplay = (env: NodeJS.ProcessEnv): boolean => !!(env.DISPLAY || env.WAYLAND_DISPLAY);

/** How to let the variables through, with Codex as the worked example. */
export function passSessionVars(): string {
  const list = LINUX_SESSION_VARS.map((v) => `"${v}"`).join(', ');
  return `If your MCP app passes only some environment variables to servers, let it pass ${LINUX_SESSION_VARS.join(', ')}. In Codex, add \`env_vars = [${list}]\` under \`[mcp_servers.superkeep]\` in ~/.codex/config.toml, then restart Codex.`;
}
