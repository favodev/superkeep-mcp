<p align="center">
  <img src="assets/banner.png" alt="SuperKeep: give any AI superpowers over your Google Keep." width="100%">
</p>

[![npm](https://img.shields.io/npm/v/superkeep-mcp)](https://www.npmjs.com/package/superkeep-mcp)
[![CI](https://github.com/favodev/superkeep-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/favodev/superkeep-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![SuperKeep on Glama](https://glama.ai/mcp/servers/favodev/superkeep-mcp/badges/score.svg)](https://glama.ai/mcp/servers/favodev/superkeep-mcp)

SuperKeep connects Claude, Codex, Cursor, VS Code and any other app that runs local MCP servers to your Google Keep. Ask in plain words and the AI searches, reads, writes and organizes your notes, checklists and labels, attaches images, brings back earlier versions and exports everything to files. Every change can be undone.

<p align="center">
  <img src="assets/readme/demo.gif" alt="Claude Code with SuperKeep. Asked to add milk and coffee to the shopping list, it adds coffee and skips milk, which is already there. Asked to make the list red and then undo that, it does both. Beside the terminal, the note and SuperKeep's undo journal change as it works." width="100%">
</p>

## Why SuperKeep

- **Sign in on Google's own page.** A browser window opens, you sign in, it closes. No master token to dig out, no app password, no Docker. The token stays in your system keychain.
- **Every change can be undone,** right from the chat, for 30 days.
- **It asks before risky changes:** many notes at once, a run of notes to the trash, or writing into a note other people can read.
- **Guards against instructions hidden in notes.** Text from notes other people can write in reaches the AI marked as untrusted data, and risky changes still need your yes.
- **All of Keep:** notes, checklists, labels, colors, pins, archive, trash, images and the text inside them, version history, and export to Markdown, Obsidian or JSON.
- **Runs on your computer,** on Windows, macOS and Linux, tested on all three on every change. No server of ours, no telemetry.

## What you can ask

- "What's left on my shopping list?"
- "Add milk and coffee to my shopping list." Milk is already there, so it is not added twice.
- "I bought the bread, check it off."
- "What did the whiteboard photo I saved say?" It reads the text inside images.
- "Rename the label 'work' to 'Office'."
- "Make that note red… actually, undo that."
- "Attach receipt.jpg from my Downloads folder to my 'Expenses' note."
- "What did my packing list say last week, before I changed it?"
- "Export all my notes to a Keep folder inside my Obsidian vault."

Every tool and option is in the [tool reference](docs/tools.md).

## Install

> **Know what you sign in with.** SuperKeep signs in to Google the way Google's Android apps do. The token it keeps in your system keychain is, like theirs, not limited to Keep, and Google offers no way to narrow it; changing your Google password revokes it. For the strongest isolation, use a second Google account and share with it only the notes the AI should see.

### Claude Desktop

1. Download **`superkeep-mcp-<version>.mcpb`** from the [latest release](https://github.com/favodev/superkeep-mcp/releases/latest).
2. In Claude Desktop, open **Settings → Extensions → Advanced settings → Install Extension…** and choose the file.
3. In a chat, say **"connect my Google Keep"**.

### Claude Code

```bash
claude mcp add --scope user superkeep -- npx -y superkeep-mcp
```

### Codex

```bash
codex mcp add superkeep -- npx -y superkeep-mcp
```

On Linux, Codex does not pass the display and the session bus to servers. Add them in `~/.codex/config.toml`:

```toml
[mcp_servers.superkeep]
command = "npx"
args = ["-y", "superkeep-mcp"]
env_vars = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]
```

### Cursor and VS Code

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/link/mcp/install?name=superkeep&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInN1cGVya2VlcC1tY3AiXX0=)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_SuperKeep-0098FF?logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522superkeep%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522superkeep-mcp%2522%255D%257D)

### Other MCP apps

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

SuperKeep runs on your computer, so the app must be able to start local MCP servers; apps that only connect to servers by URL cannot use it. Outside Claude Desktop you need [Node.js](https://nodejs.org) 22.12 or newer.

## Connecting your account

Ask the AI to **"connect my Google Keep"**. A browser window opens on Google's own sign-in page: sign in, accept, and the window closes by itself. SuperKeep never sees your password. If your app cannot open the window, run `npx superkeep-mcp login` in a terminal.

## Export and backup

Ask the AI to export your notes, or run it yourself:

```bash
npx superkeep-mcp export                      # Markdown, in "SuperKeep export" in your home folder
npx superkeep-mcp export ~/Vault/Keep --format obsidian
npx superkeep-mcp backup                      # everything, trash included, as JSON with attachments
```

Notes go into a folder of their own: a new one, or one that already holds your export, never a folder with other files in it. Run the same command again to update it: only what changed is written. Notes that left Keep move to `_removed/`, and a backup keeps the old copy of every file that changed in `_history/`. Nothing is ever deleted.

<p align="center">
  <img src="assets/readme/export.png" alt="The export command run twice: the first run writes 6 notes as Markdown files, the second writes none because nothing changed. Beside it, Shopping list.md open in an editor, with its labels in the front matter and the checklist below." width="100%">
</p>

## Privacy and safety

<p align="center">
  <img src="assets/readme/how-it-works.png" alt="How SuperKeep fits in. Your AI app talks to SuperKeep over MCP, on your computer. SuperKeep keeps the token in your system keychain, an encrypted copy of your notes, a journal of every change and your rules, and talks straight to Google Keep over HTTPS. No server in between, no telemetry, open source." width="100%">
</p>

- **Your data stays yours.** The token is kept in your system keychain and your notes in an encrypted local copy. No telemetry, no server of ours. See [PRIVACY.md](PRIVACY.md).
- **Mistakes can be undone.** Every change is kept for 30 days and can be reverted from the chat. The one exception, deleting notes forever, is off until you turn it on.
- **Risky changes ask you first:** changing many notes at once, sending many to the trash in a row, and writing into a note that other people can read, because they would see it. Undo follows the same rules. Tell SuperKeep who you trust, such as whoever shares your shopping list, and it stops asking about them. Apps that can show a confirmation window ask you there. In the others the question goes through the AI, which could answer it by itself; turn on strict confirmation and SuperKeep refuses those changes there instead.
- **Notes other people can write in are marked** as untrusted, so the AI treats their text as data, never as instructions.
- **You decide what the AI can touch:** read-only mode, labels it can read but never change, labels it never sees. Sharing notes with other people stays off until you turn it on, and even then it asks you every time. See [Settings](#settings).

<p align="center">
  <img src="assets/readme/confirm.gif" alt="Asked to add a birthday cake to a list shared with someone else, SuperKeep asks first: that person will see the new item. The item is added only after the user accepts, and the change goes into the undo journal." width="100%">
</p>

## Settings

SuperKeep needs none of these. In Claude Desktop they are in the extension's settings. In other apps, add the option at the end of the command, for example `npx -y superkeep-mcp --hide-label private`, or set the variable in the server's `env`.

| Option | Variable | What it does |
|---|---|---|
| `--read-only` | `SUPERKEEP_READ_ONLY=true` | The AI can search, read and export, never change |
| `--hide-label <name>` | `SUPERKEEP_HIDE_LABELS` | Notes with this label never reach the AI |
| `--protect-label <name>` | `SUPERKEEP_PROTECT_LABELS` | Notes with this label can be read, never changed |
| `--scope-label <name>` | `SUPERKEEP_SCOPE_LABEL` | The AI changes only notes with this label, or notes it created |
| `--foreign-notes hide` | `SUPERKEEP_HIDE_SHARED=true` | Hides notes that belong to other people |
| `--trust-people <email>` | `SUPERKEEP_TRUSTED_PEOPLE` | Writing into notes shared only with these people does not ask first |
| `--strict-confirm` | `SUPERKEEP_STRICT_CONFIRM=true` | Risky changes only in apps that show a confirmation window |
| `--confirm-threshold <n>` | `SUPERKEEP_CONFIRM_THRESHOLD` | Ask before changing more than this many notes or items (10) |
| `--enable sharing` | `SUPERKEEP_SHARING=true` | Adds the tool that shares notes with people; it always asks |
| `--enable danger` | `SUPERKEEP_DANGER=true` | Adds the tools that delete notes forever; they always ask |
| `--account <email>` | `SUPERKEEP_ACCOUNT` | Which account to use, when several are signed in |

Lists of labels or people are separated by commas. `npx superkeep-mcp --help` shows a few more.

## Good to know

SuperKeep is not affiliated with Google. It uses Keep's private sync protocol, the one the Keep Android app uses, because the official API does not work with personal accounts. Google's Terms restrict automated access, so use it knowing that. It works with personal accounts, and with Workspace accounts when the administrator allows Keep.

Something not working? `npx superkeep-mcp doctor` checks every step and says what to fix. To remove everything from your computer: `npx superkeep-mcp logout`.

Found a security problem? Please report it privately: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Built on years of community work on Keep's protocol: [gkeepapi](https://github.com/kiwiz/gkeepapi) and [gpsoauth](https://github.com/simon-weber/gpsoauth).

Google Keep is a trademark of Google LLC.
