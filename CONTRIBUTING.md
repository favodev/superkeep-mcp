# Contributing

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- **Never paste real tokens, cookies or note contents** into issues, pull requests, tests or fixtures. Use made-up demo data.
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Setup

You need Node.js 22.12 or newer.

```bash
git clone https://github.com/favodev/superkeep-mcp.git
cd superkeep-mcp
npm install
npm test
```

| Command | What it does |
|---|---|
| `npm test` | Unit and contract tests, against a simulated Keep. No Google account needed. |
| `npm run typecheck` | TypeScript checks. |
| `npm run build` | Compiles to `dist/`. |
| `npm run dev -- --help` | Runs the CLI from source. |
| `npm run eval` | Gives real requests to Claude Code (headless) against the server and a simulated Keep, and checks the result. Needs Claude Code installed and signed in. `-- --model haiku --only nested-list,ocr` runs a subset. |
| `npm run bench -- 5000` | Measures sync, memory, cache and search on a synthetic account of that many notes. |
| `npm run mcpb` | Builds the Claude Desktop bundle in `build/`. |

## How the code is organized

| Folder | Contents |
|---|---|
| `src/protocol/` | The Keep sync protocol: requests, the sync engine, the note model |
| `src/auth/` | Sign-in, the keychain, access tokens |
| `src/store/` | Encrypted local copy, undo journal, search index |
| `src/services/` | `KeepService`: every read and change the tools use |
| `src/safety/` | The policy: read-only, protected, hidden and scope labels, confirmations |
| `src/mcp/` | The MCP server: tools, resources, prompts, results |
| `src/cli/` | The `superkeep-mcp` command |
| `test/fake-keep/` | A simulated Keep server that behaves like the real one |
| `test/evals/` | The eval tasks and runner |
| `test/system/` | The real keychain and sign-in window (`npm run test:system`) |
| `docs/tools.md` | The tool reference, generated with `npm run docs` |

The comments in `src/protocol/sync.ts` and `src/services/keep.ts` list the rules of Keep's sync protocol that the code depends on. Keep them true when you change it.

## Pull requests

- Add or update tests for what you change. A new tool behavior usually needs a contract test in `test/contract/`.
- If you change what a tool does or says, run the evals for the affected tasks.
- Keep tool descriptions and messages short and actionable: they are read by AI models, and every word costs tokens.
- Run `npm run typecheck && npm test` before pushing; CI runs them on Windows, macOS and Linux.
- Add a line to [CHANGELOG.md](CHANGELOG.md) under "Unreleased".

## Testing against a real account

Changes to the protocol need a check against the real Keep. Use a Google account made for testing, with demo notes only: `node --no-warnings test/live/mcp-live.ts` creates, changes and deletes notes on the signed-in account. Never commit captured responses; `fixtures/raw/` is ignored by git for that reason.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
