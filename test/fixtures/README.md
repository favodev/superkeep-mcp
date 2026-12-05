# Fixtures

- `recorded/`: real responses from `notes/v1/changes`, recorded on 2026-12-04 on
  a test account. The recording created its own notes, kept **only** the nodes
  and labels it created, replaced emails with `test@example.com`, blanked
  personal dates and deleted everything afterwards. Files are numbered in the
  order they happened. Each file is `{ status, request?, response }`.
- `synthetic/`: hand-written from the shape of real responses, for content a
  script cannot create (images, drawings, audio, shared notes, reminders,
  formatting). All values are invented.

If these tests start failing against new recordings, Google changed the
protocol.
