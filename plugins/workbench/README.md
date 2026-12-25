# Workbench

The Pi Roam workbench plugin (`lihui.workbench`): a local-first place to register project workspaces and long-lived Bots, each Bot bound to its own Pi Roam session and its own three-layer memory directory. PR-3 ships the plugin shell and the two registries; memory injection (PR-4), delegation (PR-5), and the UI (PR-6) build on them.

## Facets (by filename, Pi Roam 1.11.0)

| File | Role |
| --- | --- |
| `plugin.json` | Manifest: name, version, title, description, icon, requires. No entrypoint fields. |
| `plugin.ts` | `workbenchPlugin`, the maker of every name the plugin declares (`lihui.workbench.<short>`). |
| `contract.ts` | Shared data shapes only: `WorkspaceRecord`, `BotRecord`, and register/update inputs. |
| `messages.ts` | The texts people read (grown by PR-6). |
| `host.ts` | Structural host types: `defineFacet` facets (`{ setup }`) and the `SessionHost` adapter over `makeWorkspace`. |
| `server.ts` | Server facet + `WorkbenchServer`: sole registry writer; creates/binds Bot sessions idempotently. |
| `worker.ts` | Worker facet skeleton (PR-4: injection + steward). |
| `web.tsx` | Web facet skeleton (PR-6: workbench UI). |
| `store.ts` | `WorkbenchStore`: the M1/M2 registries in SQLite (WAL). |

## Registries

Data lives under `~/.config/pi/workbench/` by default (configurable via `dataDir`):

```text
registry.sqlite                     workspaces + bots (sole writer: the server)
global/                             L0 user layer
workspaces/<workspaceId>/           project-shared layer
bots/<botId>/                       Bot-private layer, isolated per Bot
```

- **Workspaces (M1):** `workspaceId`, `name`, `dir`, `defaultDevModel`, `defaultReviewModel`, `agentsMdPath`. On register, update, and open the store probes `<dir>/AGENTS.md` by path only (`agentsMdPath`, or `null` when absent) — its contents are never read or copied.
- **Bots (M2):** `botId`, `name`, `role`, `workspaceId`, `mainModel`, `reflectModel`, `sessionId`. Both ids are safe slugs validated against path traversal; a Bot must bind an existing workspace. `server.ensureBotSession(botId)` creates the Bot's long-lived session through the injected `SessionHost.makeWorkspace` (`shared: false`) exactly once and binds the returned `sessionId`; later calls (including after a restart) reuse it.
- Removing a workspace or Bot deletes only its registry row — never the memory layer on disk.

The plugin has zero external runtime dependencies: `type: module`, Node >= 24, `node:sqlite` only.
