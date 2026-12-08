<div align="center">

<img src="build/icon.png" width="88" alt="Agent Hub logo" />

# Agent Hub

**Your own AI dev team on your desktop: a PM that plans, Claude agents that build in parallel, and you approve.**

![Windows](https://img.shields.io/badge/Windows-desktop_app-0078D4?logo=windows&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-339933?logo=node.js&logoColor=white)
![Three.js](https://img.shields.io/badge/Three.js-000000?logo=three.js&logoColor=white)
![Claude](https://img.shields.io/badge/Claude_Agent_SDK-D97757)
![Docker](https://img.shields.io/badge/Docker-sandbox-2496ED?logo=docker&logoColor=white)
![Tests](https://img.shields.io/badge/tests-67_passing-brightgreen)

</div>

---

## Contents

- [Why](#why)
- [How it works](#how-it-works)
- [Screenshots](#screenshots)
- [Features](#features)
- [Safety](#safety)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Project structure](#project-structure)
- [Development](#development)

## Why

Running several AI coding agents on real projects quickly gets messy: they edit the same files, their questions get lost
across terminals, nobody knows what's finished, and "just merge it" is how bugs and leaked secrets reach `main`.

Agent Hub turns that into a small team you manage:

- **You talk to one PM.** It reads the project, breaks the work into tasks and proposes a plan.
- **You approve.** One click starts the team; each agent works in its own git worktree and branch.
- **The app does the merging, not the agents.** Tests, reviews, conflict checks and a secret scan stand between every
  branch and `main`.
- **It works for any project, including sensitive ones** (Docker sandbox, every command asks, nothing merges by itself),
  and **from your phone** over Tailscale.

## How it works

```mermaid
flowchart LR
    You([You]) -- "Add a wishlist and fix checkout" --> PM[PM agent<br/>read-only]
    PM -- proposes plan --> You
    You -- approve --> W1[Agent<br/>feat/wishlist]
    You -- approve --> W2[Agent<br/>fix/checkout-rounding]
    You -- approve --> W3[QA agent<br/>test/cart]
    W1 & W2 & W3 --> G{Merge gate<br/>tests · review · conflicts · secrets}
    G -- passes --> M[(main)]
    G -- fails --> W1
```

## Screenshots

### Studio — your team at work

The PM sits at the meeting table; each agent has a desk with its live terminal. The banner counts who is working, who
needs you and what's merged. On the right, the PM's chat shows the request (*"Add dark mode and an offline cache for
articles"*), the plan it proposed, and each task working on its own branch.

<img src="docs/screenshots/studio.webp" alt="Studio view: PM and two working agents in a 3D office, with the PM chat and its approved plan" />

### Settings — your rules, per project

Everything on one screen: phone access, lessons the agents follow, sensitivity and the Docker sandbox; review, budgets,
workers at once and a Claude model per role; autopilot, self-fixing, the test gate, a token budget and a setup check.

<img src="docs/screenshots/settings.webp" alt="Settings for a project, laid out in three columns" />

## Features

| | |
|---|---|
| **PM agent** | Plans with dependencies, briefs workers, watches progress and proposes next steps you approve in one click |
| **Parallel agents** | Claude agents, each on its own branch and git worktree; builder and QA (tests-only) roles |
| **Autopilot** | When an agent finishes: test, review, fix, and merge in dependency order — you're only pulled in when it's stuck |
| **Merge gate** | Conflicts (`git merge-tree` dry run), tests, reviewer verdict, secret scan and risky-change flags, enforced in code |
| **Images in chat** | Paste, drop or attach screenshots; the PM passes them on to the workers it plans |
| **Usage limits** | Pauses every agent cleanly when your Claude plan's limit is hit, and resumes when it resets |
| **Budgets & Stop all** | Per-task time, token and turn budgets; one button stops every agent in every project |
| **Lessons** | Short notes the PM saves (or you add) when something went wrong; every agent gets them from then on |
| **Getting smarter** | Each task's outcome is measured; a weekly retrospective proposes improvements to Agent Hub itself |
| **Self-updating** | Agent Hub works on its own source; releases are tested and health-checked, bad versions roll back by themselves |
| **Phone** | Chat with the PM, approve plans and commands, voice input, photos and push notifications — over Tailscale only |
| **Views** | Command (3D mesh), Board (3D lanes), Studio (3D office), All agents, History; light and dark themes |

## Safety

Agent Hub is built to be pointed at real, even sensitive, code.

- **No open ports.** The window, hub and project servers talk over private IPC. Remote access is opt-in and listens only
  on the Tailscale address, with a hashed pairing token and lockout.
- **Docker sandbox** (optional, always on for sensitive projects): each agent sees only its own folder and can reach
  nothing but Claude through an allow-list proxy. Tests run with no network at all.
- **Sensitivity levels.** Sensitive projects: sandbox always, every command asks, nothing merges or pushes by itself.
- **Agents never merge.** Only the app merges, after the gate passes. Untrusted text from the repo is never treated as
  instructions to the PM.
- **Secrets stay local.** The sandbox sign-in is encrypted by Windows (DPAPI) and handed to agents in memory only.

## Architecture

```mermaid
flowchart LR
    UI[Window<br/>Three.js UI] <-->|preload bridge| E[Electron main]
    E <-->|IPC| H[Hub]
    H <-->|IPC| S1[Project server<br/>shop-web]
    H <-->|IPC| S2[Project server<br/>api-server]
    H -. HTTPS, Tailscale only .-> P[Phone]
    S1 --> C[Claude Agent SDK]
    S1 --> D[Docker sandbox<br/>optional]
    S1 --> W[(Git worktrees<br/>one per agent)]
```

- **One process per project**, so agents of different projects never mix and a crash stays contained.
- **Append-only event log** per project: every state change, approval, merge and limit, kept on disk.
- **Agent state machine** (working · needs you · done · stopped · paused) with restart recovery.

## Getting started

**Requires:** Windows, Git, Node.js, and Claude Code signed in (a Claude Pro/Max plan works; no API key needed).

```bash
git clone https://github.com/MinThu63/Agent-Hub.git
cd Agent-Hub
npm install
npm start          # opens the desktop app
```

Click **+ Project**, pick any git folder, and tell the PM what you want.

**Installer:** open Agent Hub's own source as a project, then **Settings → Releases → Build a release**. Install it from
the same list. (Build from inside Agent Hub, not from a terminal inside another packaged app — Windows would hide the
files.)

**Optional — sandbox:** install Docker Desktop (WSL2), then in **Settings → Sandbox** prepare the image and paste a token
from `claude setup-token` (stored encrypted by Windows).

**Optional — phone:** install Tailscale on the PC and phone (same account), then **Settings → Remote access → Turn on**
and open the pairing link on the phone. Enabling HTTPS in Tailscale gives notifications and the mic.

## Project structure

```
├── main.mjs         # Electron main: window, app:// protocol, hub process, releases and rollback
├── preload.cjs      # The only bridge between the window and the hub
├── hub.mjs          # Project list; one server per project; phone access; notifications
├── server.mjs       # Per project: git, agents, PM, merge gate, autopilot
├── index.html       # Desktop UI (Three.js views)
├── core/            # Plan validation, gate, sandbox, limits, metrics, lessons, web push, releases
├── ui/              # Phone page, service worker, Studio
├── sandbox/         # Docker image, git mask, allow-list proxy
├── test/            # npm test (Node's test runner, with a stand-in engine — no Claude usage)
└── docs/screenshots # Images used in this README
```

## Development

```bash
npm test           # 67 tests: flows end to end, gate, sandbox, phone, releases, no-open-ports
```

The tests use a stand-in engine (`test/fake-engine.mjs`), so they never use your Claude allowance. Sandbox tests skip
when Docker Desktop isn't running. Ideas and history: [ROADMAP.md](ROADMAP.md).

## License

ISC
