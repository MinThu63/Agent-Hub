# Agent Hub — notes for Claude

## Never build or install releases from Claude's own shell
The Claude desktop app is a packaged Windows app. Anything its shell (and the programs it starts: node, electron,
npm, installers) writes under `%APPDATA%` / `%LOCALAPPDATA%` is silently redirected into
`%LOCALAPPDATA%\Packages\Claude_…\LocalCache\…`. It looks fine from inside Claude, but the installed Agent Hub,
started from the Start menu, can't see it. This once hid the Claude engine and every release built that way.

- Build releases from Agent Hub itself: **Settings → Releases** (Agent Hub started from the Start menu). The release
  build refuses to run when it detects the redirection (`redirectedBy` in `core/engine-store.mjs`).
- Install from Agent Hub's own Releases list too, never by running an installer from the shell.
- Don't launch the installed Agent Hub from Claude's shell: it would also save into the redirected copy (the app warns).
- If a real AppData write is unavoidable, run it through `explorer.exe <script>.cmd`, which runs outside the package,
  and write its log somewhere outside AppData (for example `C:\Claude\`).

## Tests
`npm test` (Node's test runner). The Docker sandbox tests skip when Docker Desktop isn't running.
