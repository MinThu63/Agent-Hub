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

## Next (not built yet)
1. **Subagents** — an agent can spawn helper agents, shown as small dots under the parent.
2. **All-projects board** — one screen showing every project's agents side by side (today: switcher + overview).
3. **PM Level 2** — PM flags likely file conflicts before merging and remembers the conversation across restarts
   (it currently forgets the chat when restarted; plans survive).
4. **Small-window layout** and a **light/dark toggle**.

## PM agent — design notes
- Read-only (Read/Glob/Grep only). It proposes; nothing runs until the boss clicks approve.
- Guardrails: PM never merges or approves on its own, cannot edit files, and never auto-commits.

## Smaller ideas
- Agent-type filter and colour mode (by agent / by branch) in the top bar
- Click-to-focus a branch (dim the rest); status chips that jump to the next waiting agent
- Light theme; text search across commits
