# Changelog

All notable changes to SuperKeep are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.3] - 2026-12-08

No change to how SuperKeep works.

### Documentation

- The README shows SuperKeep at work: a demo in Claude Code, a confirmation, the export and how SuperKeep fits between your AI app and Google Keep. They are made from real sessions over demo notes, and `scripts/readme-demo/` rebuilds them.
- A short "Why SuperKeep" section, and the package now describes itself as a Google Keep MCP server, so people who search for one find it.
- `llms-install.md` lets AI agents such as Cline install SuperKeep by themselves, and `glama.json` lets the maintainer manage SuperKeep's listing on Glama.

## [0.2.2] - 2026-12-07

### Security

`keep_undo` now follows the rules of every other change. Before, it skipped them:

- Undoing a label change deleted every label created after that change, hidden labels included, so notes a hidden label kept from the AI became visible. Now an undo reverts only what that change did to labels: labels it created, renamed or deleted. It never touches a label SuperKeep's privacy settings use.
- Undo could put text or items back into a note that had been shared since, without asking. Now it asks, like any other write into a note other people can read.
- Undoing a removal from a shared note invited the person again without asking, even with sharing turned off. Now it is refused while sharing is off, and it asks while sharing is on.
- `keep_undo` with `count` stops before a change that needs the user's yes, and says which one it is.

Also:

- The `keep://note/{id}` resource marks a note someone else may have written, as the tools do, and the label index marks its title.
- A note that someone outside the trusted list can edit stays marked untrusted after you edit it. Keep does not record who wrote each part of a note.
- Notes sent to the trash, and items removed, add up across calls. Past the limit within 10 minutes, SuperKeep asks too.

These were reported in a private security review. Thank you.

### Fixed

- With two SuperKeep processes on one computer (two apps, or two Claude Code sessions), the undo history could lose entries. Entries are now only added to the journal, and the one rewrite, which removes old entries, holds a lock.
- With a scope label, a note created by another SuperKeep process can be changed without restarting.
- The sign-in window waits 10 minutes instead of 15, since its temporary folder holds a Google session while it is open.

### Release

- Publishing waits until CI has passed on the tagged commit, on every system. GitHub Actions are pinned to a commit, and npm to a version.

## [0.2.1] - 2026-12-05

### Safer

- Writing a title, text, new items or an image into a note that other people can read asks first and says who would see it. Color, pin, archive, labels and checking items hand nothing new to anyone, so they work as before. List the people you trust (`--trust-people`, `SUPERKEEP_TRUSTED_PEOPLE`, or "People you trust" in Claude Desktop) and SuperKeep stops asking about them.
- A confirmation counts only for the change that was shown. If the notes change between the preview and the yes, SuperKeep shows the new preview instead of making the change.
- Strict confirmation (`--strict-confirm`, `SUPERKEEP_STRICT_CONFIRM`, or "Strict confirmation" in Claude Desktop): in apps that cannot show a confirmation window, changes that need a yes are refused instead of being confirmed through the AI.
- `keep_export` asks before it writes to a folder for the first time. It does not ask for the default folder or for a folder that already holds your export. `keep_export` and `keep_attach_image` refuse paths on a network share.
- A label on a note the AI may not change (protected, hidden or outside the scope label) cannot be renamed, merged or deleted, and no label can take the name of a privacy label. Before, deleting or merging such a label changed those notes and returned them, hidden ones included.
- `keep_undo` no longer puts old content back on a note that is protected or hidden now, and `keep_history` does not name notes that are hidden now.
- The temporary folder of a sign-in window is deleted even when SuperKeep is closed or killed during sign-in: on the way out when it can, and the next time it starts otherwise.
- Error text that comes from the network layer is cleaned of anything that looks like a token or a signed link before it is shown.

### Fixed

- `keep_search`: a later page repeated notes or came back empty when notes were deleted between pages.
- `keep_get`: a note longer than 12,000 characters can be read in full, in parts, with `text_from`.
- `keep_versions`: `next_cursor` reaches the versions older than the first page. Before, a note with a long history showed only its newest versions.
- `keep_get_attachment`: an attachment over 5 MB is answered with the limit and where to get the file (`keep_export`), not as a failed download.
- A change that Keep saved only in part is in the journal, so `keep_undo` reverts what was saved.
- Journal entries older than the retention time are deleted from the file. Before, they stayed in it and were only skipped.
- On Linux and macOS, closing the sign-in window ends every process of that browser at once. Before, one of them could write into the temporary folder just after it was deleted and leave part of it behind.
- `keep_update`, `keep_update_items` and `keep_undo` are marked as tools that can replace content, so apps that ask before such tools do.

## [0.2.0] - 2026-12-05

### Tools

- `keep_attach_image`: attach a PNG, JPEG, GIF or WebP file from your computer to a note (up to 10 MB, a limit of SuperKeep). Keep reads the text in it, and `keep_undo` takes it off again.
- `keep_versions`: Keep's own version history of a note, with edits from every app and device, and the text or items of any past version.
- `keep_export`: save notes as Markdown, Markdown for Obsidian (labels as tags) or JSON, with their attachments. Running it again only writes what changed; nothing is ever deleted.
- `keep_share`: add people to a note or remove them. Off unless enabled (`--enable sharing`, or the "Allow sharing notes" setting in Claude Desktop), always asks first, and `keep_undo` reverts it.

### Also

- `superkeep-mcp export [folder]` and `superkeep-mcp backup [folder]` in the terminal. A backup saves every note, archived and trashed ones included, as JSON with its attachments, and keeps the old copy of every file that changed.
- Read-only mode keeps `keep_versions` and `keep_export`: neither changes your notes.

### Fixed

- Undoing twice in a row, or `keep_undo` with `count`, put back the change just undone instead of undoing the one before it.

## [0.1.0] - 2026-12-05

First public release.

### Tools

- `keep_overview`: account, totals, labels, pinned and recent notes.
- `keep_search`: full-text search that forgives accents and typos and includes text inside images, with filters for labels, color, kind, Keep's category, pinned, archived, trashed, shared, dates, attachments, links, reminders and checked items.
- `keep_get`: full notes by id, link or title, with `include` to fetch only the parts needed.
- `keep_get_attachment`: images (resized by Google to 1,568 px), drawings and recordings, with their OCR text.
- `keep_create`, `keep_update`: notes and checklists; precise text edits (append, find/replace), title, color, pin, archive, trash, labels, and conversion between note and checklist.
- `keep_add_items`, `keep_update_items`, `keep_remove_items`: checklist items with position, nesting and duplicate detection; check, rename, indent and move items; remove every checked item.
- `keep_manage_labels`, `keep_delete_label`: create, rename, delete and merge labels.
- `keep_history`, `keep_undo`: every change made through SuperKeep is journaled and can be undone.
- `keep_login`: sign in from the chat on Google's own page, and sign in again when Google stops accepting the saved sign-in.
- `keep_delete_permanently`, `keep_empty_trash`: off unless enabled, and they always ask first.

### Also

- Resources: `keep://overview`, `keep://note/{id}`, `keep://label/{name}`, `keep://attachment/{noteId}/{blobId}`.
- Prompts: weekly review, tidy labels, extract to-dos, shopping list, clean up.
- Safety: read-only mode, protected labels, hidden labels, a scope label, untrusted marking of notes shared by others, and confirmation before large or risky changes.
- Encrypted local copy of the notes: fast search, works when Google is unreachable, starts in about 0.5 s with 5,000 notes.
- `superkeep-mcp login`, `logout`, `status` and `doctor`.
- Claude Desktop bundle (`.mcpb`) with a settings screen.
- The token lives only in the system keychain. Where there is none (a Linux server, WSL, a container), SuperKeep says what to install instead of keeping it in memory until the next reboot, and checks this before opening the sign-in window.
- An icon, shown by clients that display server icons, in the Claude Desktop extension list and in the MCP Registry.
- Works with clients on both the current and the previous MCP protocol versions.
- Works with apps that pass servers only some environment variables, such as Codex. On Linux, where Codex leaves out the display and the session bus, SuperKeep names the variables to add instead of failing without a reason.
