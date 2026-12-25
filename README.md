# pi-roam-workbench

Local-first personal dev workbench for Pi Roam: Workspaces, Multi-Bot managers, 3-layer Memory, Session Steward, and Bot-to-Agent delegation.

## Requirements

- Node.js >= 24
- npm workspaces

## Layout

```
packages/memory-core/   Framework-agnostic memory engine (no Pi Roam runtime dependency)
plugins/workbench/      Pi Roam plugin `lihui.workbench`: shell, registries, beforeRequest memory injection, session steward
```

## Storage

Memory files and the event log live under `~/.config/pi/workbench/`:

```
~/.config/pi/workbench/
├── registry.sqlite               # Workspace/bot registries (plugin server is the sole writer)
├── events.sqlite                 # L1 episodes + L2 append-only events (WAL)
├── global/                       # user-level conventions and cognition
├── workspaces/<workspaceId>/     # project-shared conventions and cognition
└── bots/<botId>/                 # Bot-private conventions.md, cognition.md, cognition.history/, pending_checks.json
```

`packages/memory-core` defaults Markdown storage to `~/.config/pi/workbench/bots/<botId>/`. The data directory is configurable.

The plugin (`plugins/workbench`) registers workspaces and Bots in `registry.sqlite` (server is the sole writer), binds each Bot to its three-layer directory, and creates each Bot's long-lived session idempotently through an injected host adapter. A workspace's `AGENTS.md` is recorded by path only — never read or copied into memory storage.

`conventions.md` is user-authored and stored verbatim. Model and reflection paths can only read it.

Idle reflection (`memory.reflect(modelCaller)`) incrementally rewrites `cognition.md` from events after the persisted watermark; suspected convention conflicts are appended to `pending_checks.json` for the user to confirm. The Session Steward (`memory.createSteward(...)`) decides `none | compact | switch` deterministically at 0.8·U / 0.95·U of the usable context budget (lightweight model only in between), persists `bot_sessions`/`parts` epoch and part progress in `events.sqlite`, and carries a structured Handoff Pack across a part switch.

The workbench plugin wires that engine into Bot sessions: the server (sole writer of `registry.sqlite` and `events.sqlite`) disables each Bot session's automatic compaction via `setCompaction({ enabled: false })` on creation and on startup recovery, renders the `{ staticPrefix, epochSnapshot, deltaTail }` context per request, and executes memory tools through a typed worker↔server bridge. Each Bot worker injects memory in `beforeRequest` (request-only, byte-stable within an epoch), registers the four read-only memory tools plus `memory_bookmark`, and runs the steward loop — `onRunEnd`/idle-boundary evaluation, in-place `conversation.compact` with a `beforeCompact` checkpoint, and `conversation.reset(handoff)` rollovers deferred via `pending_rollover` and executed only by the worker itself. The server's idle fallback sweep catches missed run-end evaluations and persisted pending rollovers after restarts.

Bots can also delegate work to execution Agents (`delegate_to_agent` / `check_delegation` / `cancel_delegation`): the `delegations` table in `events.sqlite` is persisted before any host side effect, execution sessions are created bound to the target workspace and dispatched with idempotency key `requestId = exec_id`, and a serialized reconciler (run on a timer in production and on startup) recovers crashes in `creating`/`running`, distinguishes `done`/`failed`/`stopped`, locks `cancelled` against later overwrite, and delivers each concise summary (`[#e…]` anchor + exec-session reference) to the owning Bot exactly once. The production server facet wires a real Pi Roam `SessionHost` (peer `makeWorkspace` + `SessionControl` via `ServerRuntime`) and names execution sessions deterministically (`workbench-exec-<exec_id>`) so crash recovery reuses — never duplicates — a session whose creation outlived the crash.

## Scripts

```
npm install
npm run check    # tsc --noEmit
npm test         # node:test
```
