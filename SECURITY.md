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
- **SuperKeep never sees your password.** You sign in on Google's own page in a temporary browser window. SuperKeep reads only the sign-in cookie that Google sets at the end, then closes the window and deletes its profile. While the window is open (10 minutes at most), its temporary folder holds a whole Google web session: the browser's cookies, and a network log with them in it. The folder is in your user's temporary folder, and it is deleted when the window closes. If SuperKeep is killed while the window is open, it is deleted the next time SuperKeep starts.
- **The local copy of your notes is encrypted** (AES-256-GCM, key in the keychain), and so is the undo journal.
- **Text in notes is treated as data, not instructions.** A note is marked untrusted when it belongs to someone else, was last changed by someone else, or can be edited by someone not on the trusted list: Keep does not record who wrote each part of a note. Notes owned by other people can also be hidden (`SUPERKEEP_HIDE_SHARED`). Text read from images can come from anywhere too; it is data as well, but it is not marked.
- **Risky changes need the user's yes:** a change that touches many notes; notes sent to the trash or items removed past the limit within 10 minutes, counted per SuperKeep process; anything written into a note that other people can read (unless the user listed all of them as trusted); an export to a new folder; sharing; and permanent deletion. Undo is a change like any other and follows the same rules: it never invites someone again while sharing is off, and it reverts only what the undone change did to labels. The yes counts only for the change that was shown: if the notes changed in between, SuperKeep asks again.
- **Who is asked depends on the app.** Where the app can show a confirmation window, the user answers there and the AI cannot answer for them. Where it cannot, the question goes through the AI, which is told to show it and wait for the user; SuperKeep cannot check that it did. Strict confirmation (`SUPERKEEP_STRICT_CONFIRM`) refuses those changes instead.
- **The AI can be restricted:** read-only mode, protected labels (read but never change), hidden labels (never reach the AI), a scope label (only change notes with that label), and permanent deletion off by default. The label tools follow the same rules: a label on a note the AI may not change cannot be renamed, merged or deleted.

To revoke the token on Google's side, change your Google password. `npx superkeep-mcp logout` removes everything SuperKeep stored on the computer.

## In scope

- A way to get the token, the cookie or note contents out of SuperKeep (logs, errors, tool results, files, other processes).
- A way for text inside a note, or a shared note, to make SuperKeep change or reveal notes without the user's confirmation where SuperKeep promises one.
- A way around read-only mode, protected, hidden or scope labels, or the confirmation flow.
- The temporary browser profile surviving on disk after sign-in, or past the next start of SuperKeep when it was killed during sign-in.

## Out of scope

- What the AI app does with notes it was allowed to read.
- An AI that answers a confirmation by itself in an app that cannot show a confirmation window, while strict confirmation is off.
- Attacks that need control of the user's account on the computer (it can read the keychain anyway).
- Google's own services.
