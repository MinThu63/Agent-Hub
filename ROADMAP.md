# Agent Graph — roadmap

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

## Next (not built yet)
- Nothing planned. Ideas below, or whatever real use shows is awkward.

## PM agent — design notes
- Read-only (Read/Glob/Grep only). It proposes; nothing runs until the boss clicks approve.
- Guardrails: PM never merges or approves on its own, cannot edit files, and never auto-commits.

## Smaller ideas
- Agent-type filter and colour mode (by agent / by branch) in the top bar
- Click-to-focus a branch (dim the rest); status chips that jump to the next waiting agent
- Text search across commits
