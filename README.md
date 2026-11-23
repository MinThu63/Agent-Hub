<div align="center">

<img src="build/icon.png" width="88" alt="Agent Hub logo" />

# Agent Hub

**Run parallel AI coding agents. See every commit live.**

![Electron](https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-339933?logo=node.js&logoColor=white)
![Three.js](https://img.shields.io/badge/Three.js-000000?logo=three.js&logoColor=white)
![Claude](https://img.shields.io/badge/Claude_Agent_SDK-D97757)
![Gemini](https://img.shields.io/badge/Gemini_CLI-4285F4)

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
| **Parallel agents** | Claude, Gemini, DeepSeek, each isolated on its own branch |
| **PM agent** | Plans the work, briefs workers, proposes merges |
| **Live git graph** | Commits appear in real time |
| **Permission gate** | Approve or deny risky tool calls |
| **Reviewer role** | A second agent reviews a branch; open issues block the merge |
| **Merge gate** | Conflicts detected before merging |
| **Multi-project** | One window, one isolated server per repo |
| **3D views** | Command, Board, Projects constellation |
| **Desktop app** | Windows installer; agents persist across restarts |

## Architecture

```mermaid
flowchart LR
    UI[UI<br/>Three.js] <-->|WebSocket| H[Hub]
    H --> S1[Project server A]
    H --> S2[Project server B]
    S1 --> C[Claude Agent SDK]
    S1 --> G[Gemini CLI<br/>via ACP]
    S1 --> W[(Git worktrees<br/>one per agent)]
    E[Electron shell] --> H
```

## Project Structure

```
├── main.mjs      # Electron main process
├── hub.mjs       # Serves the UI, routes to project servers
├── server.mjs    # Per-project: git state, agents, PM
├── index.html    # Single-page UI (Three.js)
├── build/        # App icon
├── concepts/     # Early UI explorations
├── docs/         # Screenshots
└── ROADMAP.md
```

## Technical Highlights

- **Isolation:** one git worktree and branch per agent
- **Process isolation:** one server process per project, so agents never mix
- **Live sync:** git state pushed to the UI over WebSocket
- **Permission gate:** file edits auto-accepted; shell commands wait for approval
- **Multi-model:** Claude via Agent SDK, Gemini via CLI over ACP
- **Conflict check:** `git merge-tree` dry run before every merge
- **Persistence:** PM chat and workers restored after restart

## Getting Started

**Requires:** Git, Node.js (developed on v25), Claude Code signed in

```bash
git clone https://github.com/MinThu63/Agent-Hub.git
cd Agent-Hub
npm install
npm run app        # desktop app
npm start          # or web UI at http://localhost:3000
```

**Windows installer:** `npm run dist`
**Gemini agents (optional):** install the Gemini CLI and set `GEMINI_API_KEY`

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
