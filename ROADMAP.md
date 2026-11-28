# Agent Hub — roadmap

## Done
- Live git graph: worktrees, branches, commits, agent status on the graph
- Agent types: Claude Code, Gemini CLI (ACP), DeepSeek (via Claude Code engine)
- Chat panel: reply to agents any time, inline Allow/Deny
- Changes tab: per-file diffs, commits list, server-enforced merge gate
- Smarter git menu: hints, disabled reasons, command previews, start a task from any commit

- PM agent (Level 1 planner + single point of contact): read-only PM; the boss talks only to it;
  plans with task dependencies, auto-briefed on worker events, worker permission requests and merge/stop/tell
  proposals all approved by one click inside the PM chat

- Multiple projects: a hub (hub.mjs) serves one page and runs one isolated project server per repo; project
  switcher with attention badges, an overview, an Add project dialog, and a saved project list
- Legend popup explaining every symbol
- Reviewer role ("Second opinion"): a different agent (Claude, Gemini or DeepSeek) reviews a finished branch
  read-only and leaves comments on file/line; comments show beside the diff, can be sent to the author or
  dismissed, and open issues block the merge gate. The PM can propose reviews and is told when they finish.

- All agents screen: every project's team side by side, with one inbox for approvals from any project
  (Allow/Deny and Merge work without switching projects)

- PM Level 2: the PM's chat and plans are saved per project and restored after a restart (it resumes with a
  summary; approvals of tasks waiting on others are kept, ready-to-start tasks must be re-approved). Conflicts are detected before merging (git merge-tree dry run):
  the merge gate explains them, the Changes tab offers "Ask the agent to fix it", and the PM warns about
  overlapping files and recommends a merge order.
- Small-window layout: the PM/agent panel becomes a drawer with a backdrop below 980px; below 760px the left menu
  becomes a bottom tab bar, project buttons get their own row, and Board / All agents columns swipe sideways.

- 3D Command view ("Mesh"): the PM is a breathing wire sphere and every agent a point on dendrites, with signals running
  to working agents, a swelling point for "needs you", and merged work flowing into the PM. Light mode uses charcoal ink on
  paper with plum signals; dark mode uses white on graphite. A "Classic view" button (and reduced-motion / no-WebGL)
  falls back to the SVG orbit. three.js is installed locally and served at /vendor/three.min.js.
- 3D Board ("Lanes"): the PM sphere on the left, a `main` sphere on the right, one lane per task. Tasks slide through
  PLANNED, WORKING and NEEDS YOU, signals trail from the PM while they work, and merged tasks flow into `main` (MERGED count).
  Start/Approve, Allow/Deny, Review/Merge and Resume buttons sit beside each task; click a point to open its panel.
  Shares the "Classic view" toggle with the Command tab; narrow windows (under 760px) keep the card board.
- All agents "Mesh headers": every project card starts with a small live Mesh (PM sphere with its agents as points; working agents
  send signals, waiting ones swell, merged ones flow into the PM). One shared WebGL renderer draws all of them, charcoal on paper in
  Light mode and white on graphite in Dark mode; click a header to open the project. Uses the same "Classic view" setting as the Command tab.
- Projects "Constellation": the Projects tab shows every project as a wire orb floating in space, bigger for bigger teams, with rings of
  beads for working (moving), waiting (swelling) and done (still) agents, the current project ringed, and a ghost orb for "+ Add a project".
  Hover an orb for its details and latest commit, click to open, and use the small x on its label to remove it. Same "Classic view"
  setting and fallbacks as the other tabs; narrow windows keep the card grid.
- Light/dark theme: Warm paper (light) and Graphite (dark, neutral greys with a white accent), a toggle in the top bar, the choice is remembered,
  and until you choose it follows the system setting. All colors are theme variables.

- Helpers (subagents): when a Claude or DeepSeek agent starts helper agents, each appears as a card in the agent's
  chat and as a small dot beside the agent on the orbit, with live activity and a final report. A helper's risky
  actions still ask the boss first (the request says which helper asked). Gemini has no helpers.

- Add project can set a folder up: if it isn't a Git project (or has no commits), the dialog explains what will
  happen and one click runs git init and a first commit. Secrets and junk (.env, keys, node_modules, logs) are
  excluded through .git/info/exclude, so no visible file is added. Empty folders get an empty first commit.

- PM feedback round: Stop confirms; merged branches stay visible (from git history); live elapsed time and files edited;
  read-only shell commands auto-approved; PM actions that can't work are rejected up front; pause/resume of stopped
  workers (Claude/DeepSeek reopen their conversation); "Mark fixed" for review issues; PM can read worktrees; plans show
  the deliverable and warnings; "Unblocked" badge and PM notice; stricter PM prompt (audience first, prototype first,
  fewer bigger tasks, shared interface in every prompt).

- Reliability, PM and housekeeping round: rate-limit and
  network errors retry on their own (3 tries, growing delay) and stopped agents say why (Retry button); interrupted workers resume
  after an app restart; Settings dialog (auto-resume, auto-merge, cleanup); opt-in auto-merge of small, reviewer-approved,
  conflict-free branches; PM is told to propose a revised plan when something fails or is blocked; PM template chips (bug fix, feature,
  refactor, code review); one-click cleanup of merged branches/worktrees; Search (Ctrl+K) across commits and every chat.

- Usage tab: what each agent used, with no dollar figures — tokens (and how many were reused from cache), time worked, turns and actions per agent,
  shown as share-of-tokens and share-of-time bars, a split by agent type, a tokens-over-time line and a details table. Light and dark.

- Check-it-yourself round: per-project test command that gates merging (Run tests on the Changes tab, result and output shown);
  Preview (serves a worktree on a private local port and opens it), Open folder and Open in VS Code; Undo for merged work
  (a revert commit, nothing rewritten); desktop notifications when agents need you, finish or fail; token budget per project
  (stops all agents once, refuses new work until raised); "Always allow this command" for exact one-line commands (managed in
  Settings); setup check (Git, Node, Claude, sign-in, Gemini and DeepSeek keys); PM now picks cheaper agents for simple work and
  proposes a fix when something fails; automated tests (`npm test`) for the pure helpers in lib.mjs.

- Phase 1 — desktop only, Claude only (security fix): the hub and project servers no longer open any network port. Before, any
  web page could connect to the app's local port and, for example, change the test command, which then ran in a shell. Now the
  window, Electron, the hub and every project server talk over private IPC channels; the UI loads from the app's own `app://`
  address under a strict content policy (only its own hashed scripts, no network), branch previews are served from private
  `preview://` addresses in their own locked-down windows, navigation and new windows are blocked, and the window may only show
  notifications. Messages sent while a project is still loading are queued instead of lost. Gemini and DeepSeek were removed;
  reviews use a fresh Claude session. `npm start` opens the desktop app; the browser version and `start.ps1` are gone.
  Tests check that nothing in the app listens on a port.
- Phase 3 — Studio view (ui/studio.js): the team as a small 3D office on the shared three.js. Workers sit at desks (QA in teal),
  type faster when they make more tool calls, raise a hand with a "!" when they need you, lean back with a check when finished,
  sleep with a "paused until" sign during the usage limit, grey out when stopped, show "?" when possibly stuck; author and reviewer
  meet at the table during a review; the PM sits at the table with its open proposals; merged work is carried to the shelf; a wall
  board shows counts, queue and the Claude limit. Click a person to open their chat; drag to look around; flat list when 3D is off.
  (three.js stays on r128: the newer versions dropped the build the existing views use and change lighting, with no visible gain.)
- Phase 4 — Docker sandbox (Docker Desktop on WSL2; core/sandbox.mjs, sandbox/): each worker and reviewer runs Claude in its own
  container that sees only its worktree (read-only for reviewers), as an ordinary user, with no extra Linux capabilities and limited
  memory/CPU/processes. Its only way out is an allow-list proxy on an internal Docker network that reaches nothing but Claude's API
  (refusals are logged). No host environment or secrets go in, only the sandbox's own Claude sign-in (from "claude setup-token"),
  stored encrypted by Windows and given to the containers in memory. Tests run in a container with no network at all. Git stays on
  the host (the app saves the work; for conflicts the host starts the merge and the agent fixes the markers). In the sandbox, commands
  run without asking. The PM and host-side reviewers may only read inside the project and its worktrees. Settings shows Docker, image
  and sign-in status with "Prepare sandbox". Tests check the isolation on real Docker.
- Phase 5 — sensitivity levels: Normal or Sensitive per project. Sensitive: sandbox always on, every command asks (edits too, unless
  relaxed), autopilot does every check but never merges by itself, auto-merge and pushing are off, previews are offline, and the PM is
  told. A lock marks sensitive projects. Your code is still sent to Claude (Anthropic); the levels don't change that.
- Phase 6 — merge gate in code, budgets, stop-everything, audit: the gate now also blocks on possible secrets in the diff (until
  removed or confirmed "not a secret"), requires an approving review of the latest commit when set (always in a sensitive project;
  autopilot asks for it), and flags risky changes (dependencies and install scripts, new network calls, CI and git hooks, weaker tests,
  a changed test command) — shown to the reviewer, and in a sensitive project they must be confirmed. Confirmations are tied to the
  exact commit and logged. Per-task budgets (minutes, tokens, turns) stop a worker and keep its work. A red "Stop all" stops every
  agent in every project, empties the merge queue and un-approves tasks not yet started. The Usage tab shows the project's
  append-only activity log (starts, state changes with model and tokens, approvals, confirmations, merges, limits, stops).
  Merging stays code: no agent has any way to merge.
- Phase 7 — self-improvement: Agent Hub's own repo is the dev copy; the installed app is the stable copy. Settings → Releases (in
  Agent Hub's own project) builds a release only when the dev copy is clean, the tests pass and the new build starts and passes a
  health check; installers are kept (newest 5); install or roll back only on your approval. Each start is recorded and a version that
  fails 3 times rolls back to the newest good one by itself. Crashes (hub, project servers, window errors) are logged and land in
  Agent Hub's own PM chat so it can propose a fix.
- Phase 8 — remote control: off by default. When on, a phone page served only on this computer's Tailscale address (encrypted by
  Tailscale), paired with a one-time link (only its hash is stored), with Host/Origin checks, lockout after repeated wrong tokens and
  a log of every remote action. From the phone: watch every project, talk to a PM, answer approvals, stop agents, stop all. Sensitive
  projects are view-only (stopping still works). Merging, settings and installs are never available remotely.
- Fixes from the 26 Nov test report (docs/test-report-2026-11-26.md): sandbox can no longer get commands run on the host (the
  worktree's .git pointer is covered read-only in the container, the host verifies every worktree pointer before running git and
  never uses core.fsmonitor, agents may not edit under .git); previews resolve the real path (no Windows aliases or junctions); a
  sensitive level fails closed (mark in .git, damaged settings => sensitive); Stop all cancels retries and running tests and holds
  automatic follow-ups; stronger secret and risky-change checks (incl. network calls in tests, editor/git config files); symlinks made
  in the sandbox no longer block saving; dev runs never roll back; rollback only to older good versions; worker cap on messages and
  autopilot follow-ups; the PM chat fallback and Glob go through the same checks; per-agent sandbox networks; the token is no longer
  on a command line; safe branch names and unique worktree folders; main branch remembered per project; no restart loops; damaged
  project list kept aside; window cannot send hub-only messages; refused phone actions logged; Studio fits big teams; light markdown
  in chats. 50 tests.

## Next (agreed plan, in order)
2. Reliability: agent states + heartbeat in an event log, the task kept on disk, real PM tools instead of JSON in chat, usage-limit
   pause and resume (Claude Pro), concurrency cap, safe saving, code split into modules, full-flow tests on a fake Claude engine.
3. (done) Studio view: a three.js scene of the team (desks, meetings, raised hands), driven by the event log.
4. (done) Sandbox: Docker Desktop on WSL2, one container per agent, no network for agent commands except Anthropic's API.
5. (done) Sensitivity levels per project (Normal / Sensitive).
6. (done) Merge gate fully in code (review, tests in the sandbox, secret scan, risky-change flags, human approval when sensitive),
   per-task budgets, stop-everything button, append-only audit log, optional QA role.
7. (done) Self-improvement: stable and dev copies, promotion only after tests and a health check, automatic rollback.
8. (done) Remote control.
All eight phases are built.
9. (done) Getting smarter: every task is measured from the event log when it ends (first-try success, fix rounds, review
   issues, failing tests, tokens, minutes, times the boss stepped in) and kept per project; the PM saves lessons through its
   save_lesson tool when something went wrong or the boss corrected it, and lessons (per project and for all projects,
   editable in Settings) go to the PM and every worker; a retrospective (Settings → Releases in Agent Hub's own project, with
   a weekly reminder) hands the last 30 days of numbers and crashes to Agent Hub's own PM, which proposes improvements to
   itself as a plan; releases are compared by results per version and a clearly worse version is flagged with a rollback offer.
10. (done) Phone, part 2: https on the Tailscale name (when HTTPS certificates are on), web push notifications, a mic button,
   and pairing that survives a forgetful browser (HttpOnly cookie, paste box).

## PM agent — design notes
- Read-only (Read/Glob/Grep only). It proposes; nothing runs until the boss clicks approve.
- Guardrails: PM never merges or approves on its own, cannot edit files, and never auto-commits.

## Smaller ideas
- Agent-type filter and colour mode (by agent / by branch) in the top bar
- Click-to-focus a branch (dim the rest); status chips that jump to the next waiting agent
- Text search across commits
