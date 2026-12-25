# pi-roam-workbench

Local-first personal dev workbench for Pi Roam: Workspaces, Multi-Bot managers, 3-layer Memory, Session Steward, and Bot-to-Agent delegation.

## Requirements

- Node.js >= 24
- npm workspaces

## Layout

```
packages/memory-core/   Framework-agnostic memory engine (no Pi Roam runtime dependency)
plugins/workbench/      Reserved Pi Roam plugin package (later PRs)
```

## Storage

Memory files and the event log live under `~/.config/pi/workbench/`:

```
~/.config/pi/workbench/
├── events.sqlite                 # L1 episodes + L2 append-only events (WAL)
├── global/                       # user-level conventions and cognition
├── workspaces/<workspaceId>/     # project-shared conventions and cognition
└── bots/<botId>/                 # Bot-private conventions.md, cognition.md, cognition.history/
```

`packages/memory-core` defaults Markdown storage to `~/.config/pi/workbench/bots/<botId>/`. The data directory is configurable.

`conventions.md` is user-authored and stored verbatim. Model and reflection paths can only read it.

## Scripts

```
npm install
npm run check    # tsc --noEmit
npm test         # node:test
```
