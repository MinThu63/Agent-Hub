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

## Next (not built yet)
1. **Reviewer role** — a second agent reviews another agent's branch (read-only), posts comments on
   file/line, and a button sends the comments back to the author agent. Merge gate waits for the review.
2. **Subagents** — an agent can spawn helper agents, shown as small dots under the parent.
3. **Multiple projects** — several repos side by side, with per-project status counts.
4. **PM Level 2** — PM requests reviews from the reviewer role and flags likely file conflicts before merging.
   PM memory across restarts (it currently forgets the conversation when restarted; plans survive).

## PM agent — design notes
- Read-only (Read/Glob/Grep only). It proposes; nothing runs until the boss clicks approve.
- Guardrails: PM never merges or approves on its own, cannot edit files, and never auto-commits.

## Smaller ideas
- Agent-type filter and colour mode (by agent / by branch) in the top bar
- Click-to-focus a branch (dim the rest); status chips that jump to the next waiting agent
- Light theme; text search across commits
