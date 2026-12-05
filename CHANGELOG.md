# Changelog

All notable changes to SuperKeep are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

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

## [0.1.0]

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
