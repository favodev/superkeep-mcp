# Privacy

SuperKeep runs on your computer. It has no server of its own, sends no telemetry and has no analytics. Your notes go from Google to your computer and from there to the AI app you connected, and nowhere else.

## What SuperKeep connects to

| Service | Why |
|---|---|
| Google sign-in (`accounts.google.com`, `android.clients.google.com`) | To sign you in and get short-lived access tokens for Keep |
| Google Keep (`www.googleapis.com`, `keep.google.com`, `notes-pa.googleapis.com`, `keep.usercontent.google.com`) | To read and change your notes, upload images you attach and read earlier versions of a note |
| Google's image servers (`*.googleusercontent.com`) | To download an image or recording when the AI asks for one, or for an export |

Google handles that data under [Google's privacy policy](https://policies.google.com/privacy).

The AI app you connect SuperKeep to (Claude, Cursor, VS Code…) receives the notes the AI reads, under that app's own privacy policy. When you share a note with someone, Google gives them the note and emails them about it. Whatever is written into a note that other people can read reaches those people, so SuperKeep asks you before the AI writes there, unless you listed them as people you trust (`SUPERKEEP_TRUSTED_PEOPLE`). To keep notes away from the AI, use hidden labels (`SUPERKEEP_HIDE_LABELS`) or limit what it can change with read-only mode, protected labels or a scope label.

## What SuperKeep stores on your computer

| What | Where | Protection |
|---|---|---|
| Google token for your account | The system keychain (Windows Credential Manager, macOS Keychain, Secret Service on Linux) | Protected by your operating system |
| A copy of your notes, so search is fast and works offline | `cache.bin` in the data folder | Encrypted (AES-256-GCM) with a key kept in the keychain |
| A journal of the changes made through SuperKeep, so they can be undone | `journal.jsonl` in the data folder | Encrypted with the same key; entries older than 30 days are deleted each time SuperKeep starts (`SUPERKEEP_JOURNAL_DAYS`) |
| Which accounts are signed in (email addresses only) | `accounts.json` in the data folder | Readable only by your user |

Exports and backups are ordinary, unencrypted files in the folder you choose, so anyone who can open that folder can read them. When the AI exports to a folder for the first time, SuperKeep shows you the folder and asks before writing anything.

The data folder is `%LOCALAPPDATA%\superkeep` on Windows, `~/Library/Application Support/superkeep` on macOS and `~/.local/state/superkeep` on Linux (or `SUPERKEEP_HOME` if set).

SuperKeep never asks for, sees or stores your Google password. You sign in on Google's own page, in a temporary browser window. While it is open (10 minutes at most), its files in your temporary folder include the Google session of that window; SuperKeep deletes them when it closes. If SuperKeep is stopped before it can, they are deleted the next time it starts.

## Deleting everything

`npx superkeep-mcp logout` removes the token from the keychain and deletes the local copy and the journal. Changing your Google password also makes Google reject the token.

## Contact

Questions about privacy: open an issue at <https://github.com/favodev/superkeep-mcp/issues>. To report a security problem privately, see [SECURITY.md](SECURITY.md).
