# Agent Graph

A git-graph UI for running parallel Claude agents, each in its own git worktree.
Pick a repo, start agents on separate branches, watch their commits appear on a
live graph, approve their tool requests, and merge the results back into main.

## How it works

- `server.mjs` reads the repo's git state (branches, commits, worktrees) and
  runs agents via `@anthropic-ai/claude-agent-sdk`.
- `index.html` is the single-page UI, served at `/` and kept live over WebSocket.
- Each agent gets a worktree at `<repo>-worktrees/<branch>`, branched from the
  repo's current branch (treated as "main").
- Agents run with `acceptEdits`; any other tool use (e.g. Bash) pauses the agent
  until you click Allow or Deny.
- When an agent finishes, leftover changes are auto-committed so they show on the graph.

## Run

```
npm install ws @anthropic-ai/claude-agent-sdk
node server.mjs <path-to-git-repo> [port]
```

Then open http://localhost:3000 (default port 3000; binds to 127.0.0.1).
The repo needs at least one commit. Set `CLAUDE_BIN` to override the Claude
executable path.

## Actions

- **+ New agent**: enter a branch name and a task; creates the worktree and starts Claude.
- **Allow / Deny**: answer an agent's permission request (on the graph or in the sidebar).
- **Stop**: abort a running or waiting agent.
- **Agent cards**: click to expand the prompt, activity log and final reply.
- **Merge** (button when done, or right-click): `--no-ff` merge into main, then removes the worktree. Aborts on conflict.
- **Right-click a worktree**: Commit all changes, Push (`origin`), Merge, Rebase on main, Delete branch + worktree.
- **Right-click a commit**: Copy hash.

## Status colors

blue running · amber waiting for you · green done · gray idle/stopped
