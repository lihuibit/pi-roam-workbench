# pi-roam-workbench

A local-first personal dev workbench for [Pi Roam](https://pi.dev)
(`@earendil-works/pi-roam` >=1.10.0 <2.0.0, verified on 1.10.0 and 1.11.0): register project workspaces, give each a
long-lived **Bot** session that plans and delegates, let execution Agent
sessions do the coding in isolation, and keep everything the Bot learns in a
three-layer memory that survives model swaps, compactions, and restarts.

Current milestone: **v0.1** — plugin shell, registries, memory engine,
`beforeRequest` injection, Session Steward, Bot↔Agent delegation with crash
recovery, and the minimal workbench UI (sidebar grouping, Bot session header,
command palette, conventions/cognition panels), verified end to end.

## Capabilities (v0.1)

- **Workspaces & Bots (M1/M2)** — register Pi Roam project workspaces (with
  their local directory and per-role default models) and Bots bound to them.
  Each Bot owns one long-lived Pi Roam session (`shared: false`), created idempotently; a
  workspace's `AGENTS.md` is recorded by path only, never copied into memory.
- **Three-layer memory (M3)** — the framework-agnostic `memory-core` package:
  - `conventions.md` — the user's verbatim hard rules. **Only the user UI
    (or hand-editing the file) can write it**; the model side has no write
    path at all (see the trust boundary below).
  - `cognition.md` — a working snapshot rewritten wholesale by idle reflection,
    keeping the newest 5 versions in `cognition.history/` with `[#e…]` anchors.
  - `events.sqlite` (WAL + FTS5 trigram) — an append-only event log plus
    episode index, with secret redaction on write. Four read-only tools
    (`memory_search`, `memory_read`, `memory_episodes`, `memory_query`) and
    `memory_bookmark` let a Bot retrieve history on demand, scoped to
    global + its workspace + itself.
- **Memory injection & Session Steward (M4)** — each Bot session's automatic
  compaction is disabled (`setCompaction({ enabled: false })`); memory is
  injected per request by `beforeRequest` (static prefix → epoch snapshot →
  delta tail, byte-stable within an epoch, never written to the transcript).
  A deterministic steward decides `compact | switch` at 0.8·U / 0.95·U of the
  usable context (lightweight model only in the gray zone), executes in-place
  compaction or a handoff rollover **only inside the Bot's own worker at a
  turn/idle boundary**, and persists `part`/`epoch` progress.
- **Delegation (M5)** — `delegate_to_agent` persists the brief event and a
  `delegations` row before any side effect, creates a per-task execution
  session in the target workspace, and dispatches with an idempotency key.
  A reconciler finishes and delivers each concise summary to the Bot exactly
  once (`result:<exec_id>`), across crashes and restarts; `cancelled` is a
  lock reconciliation can never overwrite. Statuses: `creating`, `running`,
  `done`, `failed`, `stopped`, `cancelled`.
- **Workbench UI (M6, PR-6)** — additive web-facet extensions only; see below.

## Workbench UI (PR-6)

The web facet registers **additive places only** — it never registers,
replaces, or wraps the rail's own view, so it coexists with sidebar-replacing
plugins such as `pi-roam-threads`:

- **Sidebar group** (`CodingRailSections`, body slot): every registered
  workspace with its resident Bots (segment `part`/`epoch` or "no session
  yet", click to open) and their recent execution Agent sessions with live
  statuses.
- **Bot session header** (`SessionParts`, header slot): rendered only on
  registered Bot sessions — current `part`, `epoch`, context usage, an
  "换新段" (new segment) button, plus the memory panels. The button calls the
  dedicated UI bridge method `requestBotRollover`, which **persists
  `pending_rollover` only**; the Bot's worker executes the rollover at its
  next boundary, never mid-turn.
- **Command palette** (`command`): "新建工作区 / 新建 Bot" (create form →
  workspace + Bot + session), "编辑约定" (conventions editor), "换新段"
  (rollover for the session shown).
- **Conventions panel** — the Bot's `conventions.md`, editable and saveable
  only from the user UI through the server (`readConventions` /
  `saveConventions` on the UI bridge). The model/worker bridge has no
  conventions write method, no tool writes the file, and reflection only ever
  *reads* it (suspected conflicts land in `pending_checks.json`).
- **Cognition panel** — current `cognition.md`, the newest 5 versions from
  `cognition.history/` with a line-level diff against current and one-click
  rollback (the replaced version is snapshotted into history first; the
  change surfaces as a delta tail this epoch and as the snapshot from the
  next), and the pending verification items from `pending_checks.json`.

All browser → server traffic goes through one typed remote contract
(`lihui.workbench.ui`), and all worker → server traffic through a separate
one (`lihui.workbench.bridge`). The server facet is the **single writer** of
`registry.sqlite` and `events.sqlite`; the browser never opens a database or
a memory file directly.

## Architecture

```
packages/memory-core/   Framework-agnostic memory engine (no Pi Roam runtime dependency)
  src/schema.ts         SQLite WAL schema: events/episodes (FTS5), bot_sessions/parts, delegations, steward operations
  src/events.ts         Append-only event log with secret redaction
  src/files.ts          conventions.md / cognition.md (+5-version history) / pending_checks.json, atomic writes
  src/render.ts         Static prefix, epoch snapshot, delta tail (byte-stable per epoch)
  src/tools.ts          The four read-only memory tools (scoped, read-only SQL guard)
  src/reflect.ts        Idle reflection: whole-file cognition rewrite, conflicts → pending_checks
  src/steward.ts        Thresholds, deterministic decisions, handoff packs, light model in the gray zone
plugins/workbench/      Pi Roam plugin `lihui.workbench` (one folder per facet, by filename)
  server.ts             Server facet: sole writer; registries, memory/steward/delegation/UI bridges, reconciler
  worker.ts             Worker facet (per Bot session): beforeRequest injection, 8 tools, steward execution
  web.tsx / ui.ts       Web facet (per tab): sidebar group, Bot header + panels, palette commands
  web-wrappers.ts       React host wrappers (hooks at top level: useHeld first, held.plain into effects/handlers)
  web-host.ts           Static peer resolution for the web facet (tokens/registrars), structural fallback headlessly
  piroam-host.ts        Real Pi Roam SessionHost adapter (makeWorkspace, SessionControl, placed folders)
  contract.ts           Shared shapes + the two declared remote bridge contracts (worker bridge, UI bridge)
  host.ts / store.ts    Structural host types; the registry store (registry.sqlite, WAL)
  plugin.ts / messages.ts  Name maker (`lihui.workbench.<short>`); en/zh UI texts
```

Dependency discipline: **zero external runtime `dependencies`** in both
packages. `@earendil-works/pi-roam` is a peer dependency (`>=1.10.0 <2.0.0`, optional),
statically imported — the only shape Pi Roam's `buildFacet` admits (host
packages are externalized and answered synchronously at facet evaluation;
a facet declares synchronously, with no top-level await) — so in a real Pi
the running instance's contracts/registries are used. Headlessly (no peer
installed), a dev-only resolution stub (`test-support/peer-stub/`, loaded by
the test script) marks the imports absent and marked structural fallbacks
with the same names+versions stand in, so the whole repo type-checks and
tests with no peer installed. Pure ESM TypeScript, Node ≥ 24
(`node:sqlite`, `node:test`).

## Data directory

Everything lives under `~/.config/pi/workbench/` (configurable via `dataDir`):

```
~/.config/pi/workbench/
├── registry.sqlite                  # workspaces + bots (server is the sole writer)
├── events.sqlite                    # events/episodes + bot_sessions/parts + delegations (WAL)
├── global/                          # user-level conventions/cognition layer
├── workspaces/<workspaceId>/        # project-shared conventions.md, cognition.md, cognition.history/, pending_checks.json
└── bots/<botId>/                    # Bot-private layer (default-isolated per Bot)
    ├── bot.json
    ├── conventions.md               # user-authored, verbatim
    ├── cognition.md                 # reflection-rewritten snapshot
    ├── cognition.history/           # newest 5 versions (diff + rollback)
    └── pending_checks.json          # suspected stale conventions awaiting the user
```

## Install & load in Pi Roam >=1.10.0 <2.0.0

Requires Node ≥ 24 (Pi Roam 1.11.0 itself wants Node ≥ 26.15.1 to run;
Pi Roam 1.10.0 likewise runs on Node 26). The peer range is
`>=1.10.0 <2.0.0`, verified against both 1.10.0 and 1.11.0.

```bash
npm ci            # standalone toolchain (typescript, @types/node) — no runtime deps
npm run check     # strict typecheck, both packages
npm test          # headless test suite (peer-dependent tests skip)
```

To load it into a real Pi, install this repository root as a plugin
folder source on the running Pi (it shows what it found and asks
first; `--yes` installs without asking):

```bash
pi-roam plugin install /path/to/pi-roam-workbench
# or, without the prompt:
pi-roam plugin install /path/to/pi-roam-workbench --yes
# then start/apply the Pi; the plugin appears as `lihui.workbench`.
```

The older folder-discovery route also works: Pi Roam loads folder
plugins from `~/.config/pi/plugins/` (family) or the Pi's own
`plugins/` directory and watches for changes (Apply to roll out
edits). Symlink **this repository root** there — its `package.json`
`chord.plugins` (`plugins/*`) discovers the workbench plugin:

```bash
mkdir -p ~/.config/pi/plugins
ln -s /path/to/pi-roam-workbench ~/.config/pi/plugins/pi-roam-workbench
# then start/apply the Pi; the plugin appears as `lihui.workbench`.
```

Notes:

- Folder sources don't run `npm install` for you; this plugin needs none
  (zero runtime dependencies — the running Pi provides the peer APIs).
- Register the repository root (its `package.json` `chord.plugins`
  discovers `plugins/*`) or a root containing the `plugins/` folder,
  not the `plugins/` folder itself as the discovery root. Do **not**
  symlink `plugins/workbench` on its own: the bundler resolves
  symlinks to their real path, and the plugin's relative import of
  the sibling `../../packages/memory-core` would then land outside
  the plugin's root and fail the build ("outside the plugin's root").
  Keep the repository cloned intact for the same reason (verified
  against real `buildFacet` builds on Pi Roam 1.10.0 and 1.11.0).
- `pi-roam plugin check plugins/workbench` validates the manifest/facets
  (exit 0). Three warnings are expected and intentional: the peer is not a
  devDependency and `tsconfig.json` does not extend the peer's plugin config,
  because standalone `npm ci && npm run check` must pass with no peer
  installed; the plugin-maker warning reflects the structural maker in
  `plugin.ts`, which keeps every importer cycle-free headlessly.

## Development

```bash
npm ci
npm run check    # tsc --noEmit (memory-core + workbench plugin, strict)
npm test         # node:test — memory-core + plugin suites
```

Optional real-peer verification (the full suite against the actual
`@earendil-works/pi-roam` contracts — the peer range is
`>=1.10.0 <2.0.0`, verified on both 1.10.0 and 1.11.0; the npm probe
below installs 1.11.0 — expect 0 skipped / 0 fail):

```bash
mkdir -p /tmp/pi-roam-probe && cd /tmp/pi-roam-probe
npm init -y && npm install @earendil-works/pi-roam@1.11.0 jsdom
cd <this repo>
ln -s /tmp/pi-roam-probe/node_modules/@earendil-works node_modules/@earendil-works
ln -s /tmp/pi-roam-probe/node_modules/react node_modules/react
ln -s /tmp/pi-roam-probe/node_modules/react-dom node_modules/react-dom
ln -s /tmp/pi-roam-probe/node_modules/scheduler node_modules/scheduler
ln -s /tmp/pi-roam-probe/node_modules/jsdom node_modules/jsdom
npm test          # peer tests un-skip; run with Node ≥ 26 for the CLI checks
rm node_modules/@earendil-works node_modules/react node_modules/react-dom node_modules/scheduler node_modules/jsdom
rm -rf /tmp/pi-roam-probe
npm ci            # restore a clean standalone node_modules
```

(Pi Roam's CLI requires Node 26.15.1; the test suite itself runs on Node 24+.)
