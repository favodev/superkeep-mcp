# Installing SuperKeep (for AI agents such as Cline)

SuperKeep is a local MCP server for Google Keep. It runs with `npx`: there is nothing to clone or build.

## Requirements

Node.js 22.12 or newer. Check with `node --version`. If it is older or missing, ask the user to install it from https://nodejs.org.

## Add the server

Add this to the MCP settings (for Cline, `cline_mcp_settings.json`):

```json
{
  "mcpServers": {
    "superkeep": {
      "command": "npx",
      "args": ["-y", "superkeep-mcp"]
    }
  }
}
```

If the server does not start on Windows because `npx` is not found, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "superkeep-mcp"]`.

There is no API key and no environment variable to set.

## Sign in

Call the `keep_login` tool, or ask the user to say "connect my Google Keep". A browser window opens on Google's own sign-in page; the user signs in and the window closes by itself. Never ask the user for their Google password: SuperKeep never needs it.

If the window cannot open, ask the user to run `npx superkeep-mcp login` in a terminal.

## Check that it works

Call `keep_overview`. It returns the labels, the totals and the most recent notes.

If something fails, ask the user to run `npx superkeep-mcp doctor` in a terminal: it checks every step and says what to fix.

## Optional settings

Read-only mode, labels the AI may read but never change, labels it never sees, and the other options are environment variables. The README lists them under Settings, and `npx superkeep-mcp --help` too.
