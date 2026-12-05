# Security

## Reporting a vulnerability

Please report security problems privately, through GitHub: **Security → Report a vulnerability** on <https://github.com/favodev/superkeep-mcp/security/advisories/new>. Do not open a public issue.

Include what you found, how to reproduce it and what an attacker could do with it. You will get an answer within 7 days. Fixed issues are credited in the release notes unless you prefer otherwise.

Never include real tokens, cookies or note contents in a report. If you need to show one, replace it with a placeholder.

## Supported versions

Security fixes go into the latest release. Update with `npx superkeep-mcp@latest`, or download the latest `.mcpb` from the releases page.

## How SuperKeep protects your account

Knowing the design helps judge what counts as a vulnerability.

- **The Google token is a long-lived credential, and it is not limited to Keep.** Keep's sync protocol uses the same kind of token as Google's Android apps; whoever gets it could reach other Google services of the account too, and Google offers no way to narrow it. SuperKeep stores it only in the system keychain, never in files, logs, tool results or error messages, and never sends it anywhere but Google. For the strongest isolation, use a separate Google account and share with it only the notes the AI should see.
- **SuperKeep never sees your password.** You sign in on Google's own page in a temporary browser window. SuperKeep reads only the sign-in cookie that Google sets at the end, then closes the window and deletes its profile.
- **The local copy of your notes is encrypted** (AES-256-GCM, key in the keychain), and so is the undo journal.
- **Text in notes is treated as data, not instructions.** Notes shared by other people are marked untrusted and can be hidden (`SUPERKEEP_HIDE_SHARED`). Changes that touch many notes, and every permanent deletion, need the user's confirmation.
- **The AI can be restricted:** read-only mode, protected labels (read but never change), hidden labels (never reach the AI), a scope label (only change notes with that label), and permanent deletion off by default.

To revoke the token on Google's side, change your Google password. `npx superkeep-mcp logout` removes everything SuperKeep stored on the computer.

## In scope

- A way to get the token, the cookie or note contents out of SuperKeep (logs, errors, tool results, files, other processes).
- A way for text inside a note, or a shared note, to make SuperKeep change or reveal notes without the user's confirmation where SuperKeep promises one.
- A way around read-only mode, protected, hidden or scope labels, or the confirmation flow.
- The temporary browser profile surviving on disk after sign-in.

## Out of scope

- What the AI app does with notes it was allowed to read.
- Attacks that need control of the user's account on the computer (it can read the keychain anyway).
- Google's own services.
