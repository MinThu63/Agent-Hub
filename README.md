<div align="center">

<img src="build/icon.png" width="88" alt="Agent Hub logo" />

# Agent Hub

**Run parallel AI coding agents. See every commit live.**

![Electron](https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-339933?logo=node.js&logoColor=white)
![Three.js](https://img.shields.io/badge/Three.js-000000?logo=three.js&logoColor=white)
![Claude](https://img.shields.io/badge/Claude_Agent_SDK-D97757)

<img src="docs/command.png" width="900" alt="Agent Hub command view" />

</div>

## Table of Contents

- [Motivation](#motivation)
- [Features](#features)
- [Architecture](#architecture)
- [Project Structure](#project-structure)
- [Technical Highlights](#technical-highlights)
- [Getting Started](#getting-started)
- [Screenshots](#screenshots)
- [Roadmap](#roadmap)
- [License](#license)

---

## Motivation

Several AI agents on one repo means:

- Conflicting edits
- No visibility into progress
- Permission prompts lost across terminals

**Agent Hub:** one agent per git worktree, one dashboard to watch, approve, and merge.

## Features

| | |
|---|---|
| **Parallel agents** | Claude agents, each isolated on its own branch and worktree |
| **PM agent** | Plans the work, briefs workers, proposes merges |
| **Live git graph** | Commits appear in real time |
| **Reliable states** | Working, needs you, finished, stopped, paused; every change in an append-only log; tasks kept on disk |
| **Claude usage limit** | Pauses every agent cleanly and resumes when your plan resets; plan usage in the top bar |
| **Permission gate** | Approve or deny risky tool calls; QA workers may only touch tests |
| **Sandbox** | Optional Docker sandbox: each agent sees only its folder and can reach nothing but Claude |
| **Sensitivity levels** | Sensitive projects: sandbox always, every command asks, nothing merges or pushes by itself |
| **Merge gate (code)** | Conflicts, tests, reviews, secrets in the diff and risky changes — only the app merges, never an agent |
| **Budgets and Stop all** | Per-task time/token/turn budgets; one button stops every agent everywhere |
| **Studio** | The team as a 3D office: desks, meetings, raised hands, paused agents asleep |
| **Self-improvement** | Agent Hub works on its own repo; releases are tested and health-checked; bad versions roll back |
| **Remote control** | Optional phone page over Tailscale only; sensitive projects are view-only |
| **Desktop app** | Windows installer; no network port opened unless you turn on remote access |

## Architecture

```mermaid
flowchart LR
    UI[Window<br/>Three.js] <-->|private IPC bridge| E[Electron main]
    E <-->|IPC| H[Hub]
    H <-->|IPC| S1[Project server A]
    H <-->|IPC| S2[Project server B]
    S1 --> C[Claude Agent SDK]
    S1 --> W[(Git worktrees<br/>one per agent)]
```

## Project Structure

```
├── main.mjs      # Electron main process: window, app:// and preview:// addresses, hub process
├── preload.cjs   # The only bridge between the window and the hub
├── hub.mjs       # Project list; routes messages to project servers
├── server.mjs    # Per-project: git state, agents, PM
├── lib.mjs       # Pure helpers (command rules, previews, window policy), unit tested
├── index.html    # Single-page UI (Three.js)
├── test/         # npm test
├── build/        # App icon
├── concepts/     # Early UI explorations
├── docs/         # Screenshots
└── ROADMAP.md
```

## Technical Highlights

- **Isolation:** one git worktree and branch per agent
- **Process isolation:** one server process per project, so agents never mix
- **No open ports:** the window, hub and project servers talk over private IPC channels; a strict content policy blocks any network access from the window
- **Permission gate:** file edits auto-accepted; shell commands wait for approval
- **Conflict check:** `git merge-tree` dry run before every merge
- **Persistence:** PM chat and workers restored after restart

## Getting Started

**Requires:** Git, Node.js (developed on v25), Claude Code signed in

```bash
git clone https://github.com/MinThu63/Agent-Hub.git
cd Agent-Hub
npm install
npm start          # opens the desktop app
npm test           # unit and no-open-ports tests
```

**Windows installer:** `npm run dist` (or Settings → Releases in Agent Hub's own project)

**Optional — sandbox:** install Docker Desktop (WSL2), then in Settings → Sandbox press *Prepare sandbox* and paste a token from `claude setup-token` (stored encrypted by Windows). If Docker Desktop crashes on start with an error about `dockerInference`, turn off *Docker Model Runner* in its settings.

**Optional — remote control:** install Tailscale on this computer and your phone (same account), then Settings → Remote access → *Turn on* and open the pairing link on the phone.

## Screenshots

| Command | Board |
|---|---|
| <img src="docs/command.png" /> | <img src="docs/board.png" /> |

| Permission request | PM plan |
|---|---|
| <img src="docs/permission.png" /> | <img src="docs/pm-plan.png" /> |

| Git history | Light theme |
|---|---|
| <img src="docs/graph.png" /> | <img src="docs/command-light.png" /> |

## Roadmap

**Done**
- Live git graph, chat panel, per-file diffs
- PM agent with plans and one-click approvals
- Reviewer role and conflict-aware merge gate
- Multi-project hub, 3D views, light and dark themes

**Next:** ideas in [ROADMAP.md](ROADMAP.md)

## License

ISC
