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
└── bots/<botId>/                 # Bot-private conventions.md, cognition.md, cognition.history/, pending_checks.json
```

`packages/memory-core` defaults Markdown storage to `~/.config/pi/workbench/bots/<botId>/`. The data directory is configurable.

`conventions.md` is user-authored and stored verbatim. Model and reflection paths can only read it.

Idle reflection (`memory.reflect(modelCaller)`) incrementally rewrites `cognition.md` from events after the persisted watermark; suspected convention conflicts are appended to `pending_checks.json` for the user to confirm. The Session Steward (`memory.createSteward(...)`) decides `none | compact | switch` deterministically at 0.8·U / 0.95·U of the usable context budget (lightweight model only in between), persists `bot_sessions`/`parts` epoch and part progress in `events.sqlite`, and carries a structured Handoff Pack across a part switch.

## Scripts

```
npm install
npm run check    # tsc --noEmit
npm test         # node:test
```
