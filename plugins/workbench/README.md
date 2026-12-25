# Workbench

The Pi Roam workbench plugin (`lihui.workbench`): a local-first place to register project workspaces and long-lived Bots, each Bot bound to its own Pi Roam session and its own three-layer memory directory. PR-3 ships the plugin shell and the two registries; PR-4 adds `beforeRequest` memory injection, automatic-compaction override, the five memory tools, and the Session Steward loop; delegation (PR-5) and the UI (PR-6) build on them.

## Facets (by filename, Pi Roam 1.11.0)

| File | Role |
| --- | --- |
| `plugin.json` | Manifest: name, version, title, description, icon, requires. No entrypoint fields. |
| `plugin.ts` | `workbenchPlugin`, the maker of every name the plugin declares (`lihui.workbench.<short>`). |
| `contract.ts` | Shared data shapes only: `WorkspaceRecord`, `BotRecord`, register/update inputs, and the typed worker↔server `WorkbenchBridge`. |
| `messages.ts` | The texts people read, including the memory tool descriptions (grown by PR-6). |
| `host.ts` | Structural host types: `defineFacet` facets (`{ setup }`), the `SessionHost`/`SessionAgent` adapters (`makeWorkspace`, `setCompaction`), the harness's durable conversation, tool registration, and worker hooks. |
| `server.ts` | Server facet + `WorkbenchServer`: sole writer of `registry.sqlite` and `events.sqlite`; creates/binds Bot sessions idempotently, disables their automatic compaction, renders memory context, evaluates steward decisions, and runs the idle fallback sweep. |
| `worker.ts` | Worker facet + `BotWorker`: `beforeRequest` memory injection, the 4 read-only tools + `memory_bookmark`, and steward execution (`conversation.compact` / `conversation.reset`) at run-end/idle boundaries. |
| `web.tsx` | Web facet skeleton (PR-6: workbench UI). |
| `store.ts` | `WorkbenchStore`: the M1/M2 registries in SQLite (WAL). |

## Registries

Data lives under `~/.config/pi/workbench/` by default (configurable via `dataDir`):

```text
registry.sqlite                     workspaces + bots (sole writer: the server)
events.sqlite                       memory events/episodes + bot_sessions/parts (sole writer: the server)
global/                             L0 user layer
workspaces/<workspaceId>/           project-shared layer
bots/<botId>/                       Bot-private layer, isolated per Bot
```

- **Workspaces (M1):** `workspaceId`, `name`, `dir`, `defaultDevModel`, `defaultReviewModel`, `agentsMdPath`. On register, update, and open the store probes `<dir>/AGENTS.md` by path only (`agentsMdPath`, or `null` when absent) — its contents are never read or copied.
- **Bots (M2):** `botId`, `name`, `role`, `workspaceId`, `mainModel`, `reflectModel`, `sessionId`. Both ids are safe slugs validated against path traversal; a Bot must bind an existing workspace. `server.ensureBotSession(botId)` creates the Bot's long-lived session through the injected `SessionHost.makeWorkspace` (`shared: false`) exactly once and binds the returned `sessionId`; later calls (including after a restart) reuse it.
- Removing a workspace or Bot deletes only its registry row — never the memory layer on disk.

## Memory injection and the Session Steward (PR-4)

- **Automatic compaction off:** right after creating a Bot session, and again on server startup recovery (`WorkbenchServer.startupRecovery` / `recoverBotSessionsOnStartup()`), the server calls the session agent's `setCompaction({ enabled: false })`. Re-ensuring a bound session re-applies it idempotently.
- **`beforeRequest` injection:** each Bot worker renders the memory-core context triple (`staticPrefix`, `epochSnapshot`, `deltaTail`) through the bridge and injects it into that one request only — never into the durable transcript. Within an epoch the prefix + snapshot are byte-for-byte stable; only the delta tail moves. Compaction and rollover bump `epoch`, refreshing the snapshot.
- **Tools:** every Bot worker registers `memory_search`, `memory_read`, `memory_episodes`, `memory_query` (read-only) and `memory_bookmark`. Execution crosses the bridge to the server, which scopes by the Bot's registry `(botId, workspaceId)` and is the only writer of `events.sqlite`/`registry.sqlite`.
- **Steward loop:** `onRunEnd` metrics are evaluated by the server-side steward; the worker executes `compact` via `conversation.compact(instructions)` (with `beforeCompact` supplying the structured checkpoint) or `switch` via `conversation.reset(handoff)`, then reports completion so the server records an episode and advances `epoch` (compact) or `part`+`epoch` (switch). A manual rollover is only ever recorded by the server as `pending_rollover` (`requestBotRollover`) and executed by the worker at its next run-end/idle boundary. `sweepIdleBotSessions()` is the idle fallback for missed `onRunEnd` hooks and persisted pending rollovers across restarts.

The plugin has zero external runtime dependencies: `type: module`, Node >= 24, `node:sqlite` only.
