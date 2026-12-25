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

- **Automatic compaction off:** right after creating a Bot session, and again on server startup recovery (`WorkbenchServer.startupRecovery` / `recoverBotSessionsOnStartup()`), the server calls the session agent's `setCompaction({ conversation: <primary ConversationKey>, compaction: { enabled: false } })` — the real Pi Roam 1.11.0 sessions-contract shape, with the primary conversation key resolved through the host adapter (`SessionHost.primaryConversationKey`), never the raw `sessionId` cast as a key. Re-ensuring a bound session re-applies it idempotently. Startup recovery isolates each Bot (one failing or missing agent never aborts the rest) and returns a structured `{ disabled, failed, missing }` summary.
- **`beforeRequest` injection:** each Bot worker renders the memory-core context triple (`staticPrefix`, `epochSnapshot`, `deltaTail`) through the bridge and injects it into that one request only — never into the durable transcript. Within an epoch the prefix + snapshot are byte-for-byte stable; only the delta tail moves. Compaction and rollover bump `epoch`, refreshing the snapshot.
- **Tools:** every Bot worker registers `memory_search`, `memory_read`, `memory_episodes`, `memory_query` (read-only) and `memory_bookmark`. Execution crosses the bridge to the server, which scopes by the Bot's registry `(botId, workspaceId)` and is the only writer of `events.sqlite`/`registry.sqlite`.
- **Worker registration (real chord shape):** in real chord, a facet setup's `FacetSelf` can only `contribute` — registries are read on a served object's `PartSelf`. The worker facet therefore synchronously serves a host-lifetime local object (`host.serve(BotSessionObject, …)`); its factory reads `OpenHarness.durable` via `self.registry(SessionHarness)`, this session's id via `self.registry(WorkerRuntime).value.session`, gets the server bridge via `self.get(WorkbenchBridgeContract, { session })`, and synchronously `self.contribute(HarnessPlugins, [defineExtension(…)])` (generation/compaction hooks via `hook(GenerationTask, …)` / `hook(CompactionTask, …)`, five tools via `defineTool`). Registry/contract tokens are shared by name+version, so the local structural tokens are the real registries to a chord host. Hook returns follow the real contract: `beforeRequest` → `{ messages } | undefined`, `beforeCompact` → `{ kind: "summary", summary } | { kind: "decline" } | undefined`; `onRunEnd(end, api, context)` is a non-blocking observer (only clean `answered` ends are evaluated — aborted/failed/reset/cut ends skip), and `conversation.compact(...)` yields a `TaskId` settled via `harness.waitForTask` before completion is reported.
- **Cross-process bridge:** server and worker are separate processes, so the bridge is a formal remote contract (`WorkbenchBridgeContract`, `lihui.workbench.bridge` v1, hosted on the server, addressed by `session`), served by the server facet via `host.serve` and consumed by the worker through a contract reference (`createWorkbenchBridgeClient`). Headless tests inject a `WorkbenchBridge` into `BotWorker` directly, or simulate separate hosts connected only through the contract.
- **Session vs conversation identity:** every bridge call is scoped by the worker's bound Pi Roam `sessionId` — never by `api.conversationId` (Durable's decimal conversation id, e.g. `"2"`). Hooks/tools act only on the primary (root) conversation (`harness.root(context)`, or an explicit `primaryConversationId`); auxiliary conversations are ignored. `beforeCompact` is scoped to steward compactions this worker itself is executing (in-flight flag): it returns `undefined` for non-Bot sessions, non-primary conversations, and manual `/compact` calls — with or without custom instructions.
- **Steward loop:** metrics are evaluated by the server-side steward, and every execution goes through a server claim with a unique `operationId` under a lease (`claimStewardOperation(sessionId, …)` with `ownerToken` + expiry — default 5 minutes, renewed while a compaction task is awaited; ownership is reverse-resolved from `sessionId`, never trusting a caller-supplied `botId`). The worker executes `compact` or `switch` exactly once per operation — per-Bot promise queue serialization, the persisted `executed` marker written immediately after local `reset()`/`compact()` (before completion), and lease takeover after expiry (including legacy `NULL`-lease rows) mean a failed completion or a worker restart resumes by bookkeeping only, never re-invoking `compact`/`reset`, and never deadlocks on a stale `claimed` row. Legacy databases are migrated by a transactional table rebuild that widens the operations `CHECK` to include `'executed'`. A non-`"completed"` settled compaction task (`failed`/`aborted`/…) releases the claim without advancing `epoch` or writing an episode. `completeCompaction`/`completeRollover` are strictly idempotent by `operationId` (no duplicate `epoch`/`part` bumps, no duplicate episodes). A manual rollover is only ever recorded by the server as `pending_rollover` (`requestBotRollover`) and executed by the worker at its next run-end/idle boundary; `compact` intent persists symmetrically as `pending_compaction`.
- **Idle fallback sweep:** `sweepIdleBotSessions()` queries real context usage through the injected `contextUsage(bot)` host adapter (unavailable usage skips the Bot and is reported, never defaulted to 0), persists pending compact/switch intents, and claims operations; `startIdleSweep(intervalMs)` requires an explicit idle-bot source (`source` argument or `listIdleBots` option), runs on a timer, deduplicates `onBotIdle` notifications per pending operation, and wakes workers via the `onBotIdle` hook (`stopIdleSweep()` / `dispose()` shut it down). Tests call the sweep directly, no flaky timers.

The plugin has zero external runtime dependencies: `type: module`, Node >= 24, `node:sqlite` only.
