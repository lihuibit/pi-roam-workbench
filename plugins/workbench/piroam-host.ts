// The real Pi Roam 1.11.0 `SessionHost` adapter for the production
// server facet. Built from the peer's server/sessions modules
// (`@earendil-works/pi-roam/v1/server` + `/v1/sessions`, statically
// imported — the only shape `buildFacet` admits, since a facet
// declares synchronously with no top-level await; the peer stays
// OPTIONAL with zero runtime dependencies via the standalone stub
// marker in `contract.ts`, exactly like `contract.ts` itself):
//
// - `makeWorkspace` is the peer's trusted-server helper
//   `makeWorkspace(things, SessionWorkspace, { workspace, name,
//   input: { model, location, shared }, by }, ctx)`, made right below
//   the Pi workspace (`things.pi`), by this plugin; a session's
//   workspace id IS its session id. A requested workspace folder is
//   bound as a folder `LocationChoice` on the local machine (resolved
//   via the seeded `ThisDevice` thing through `OneThing`, placed via
//   the peer `placedLocation`) — never `location: null` (scratch).
// - `SessionControl` is reached the way server recipes do:
//   `runtime.host.root(async (root) => (await
//   root.get(SessionControl, { session })).send(input, root), ctx)`
//   with `runtime` read (at use time) from the `ServerRuntime`
//   registry (`pi.server-runtime`) — never a bare `{}` context.
// - `findSessionByName` lists the Pi workspace's `children` and
//   matches the deterministic execution-session name, so crash
//   recovery reuses a session whose id never reached SQLite.
// - Bot-session compaction uses the session agent thing
//   (`AgentKind.contract` via the session's `ThingsList` row) with
//   the primary conversation key `ROOT_MAIN`.
//
// Every peer-shaped piece is injectable via deps, so tests drive the
// adapter with real-shaped fakes and no chord host of its own.
//
// LIFETIME (hotfix): a host built here captures handles bound to ONE
// Served instance's `PartSelf` (`Things`, the `ServerRuntime` registry
// handle, the `ThisDevice` `OneThing`). It must therefore be built
// PER SERVED INSTANCE and never cached on a cross-instance singleton:
// when that instance unmounts chord releases its handles and every
// later call throws "pi.things.things: released". The production
// facet builds a fresh host per instance (see `server.ts`);
// `isAlive()` lets the shared server prune a released instance's host
// and fall back to any currently alive instance's host. NOTE (PR #20,
// verified on the real Chord peer): the `ServerRuntime` registry
// value does NOT signal release — `self.registry(ServerRuntime)`
// keeps returning the last/current host-wide runtime even after a
// Served instance ends — whereas the captured `Things` (and
// `ThisDevice`) references DO: their `ref.state.value` flips to
// `{ kind: "ended", error: { code: "released", … } }` and calls on
// them reject with a released-handle error. `isAlive()` therefore
// probes the reference states (plus the registry getter as an
// additional signal) and never relies on the registry alone.

import * as piRoamEnvironmentsModule from "@earendil-works/pi-roam/v1/environments";
import * as piRoamServerModule from "@earendil-works/pi-roam/v1/server";
import * as piRoamServerEnvironmentsModule from "@earendil-works/pi-roam/v1/server/environments";
import * as piRoamSessionsModule from "@earendil-works/pi-roam/v1/sessions";
import { piRoamPeer, realPeerModule, resolveBridgeContext } from "./contract.ts";
import {
  createRegistryToken,
  type ContractReference,
  type PartSelf,
  type SessionControl,
  type SessionHost,
  type SessionModelChoice,
} from "./host.ts";
import { workbenchPlugin } from "./plugin.ts";

/** The peer `/v1/server` surface this adapter uses (null when the peer is absent). */
export interface PiRoamServerPeerModules {
  ServerRuntime: unknown;
  Things: unknown;
  makeWorkspace?: unknown;
  OneThing?: unknown;
}

/** The peer `/v1/environments` surface this adapter uses (null when absent). */
export interface PiRoamEnvironmentsPeerModules {
  ThisDevice?: unknown;
}

/** The peer `/v1/sessions` surface this adapter uses (null when the peer is absent). */
export interface PiRoamSessionsPeerModules {
  SessionControl: unknown;
  SessionWorkspace: unknown;
  AgentKind?: unknown;
  ROOT_MAIN?: unknown;
  /** `SessionStart` (sessions plugin): holding it starts the session's worker. */
  SessionStart?: unknown;
  /**
   * `ConversationChoice` (sessions plugin, PR #14 §1): one
   * conversation's composer model choice read server-side by key —
   * the model the user picked in the chat input box, whether or not
   * any plugin registry recorded it.
   */
  ConversationChoice?: unknown;
}

function loadPeerModule(
  namespace: unknown,
  required: string[],
): Record<string, unknown> | null {
  const loaded = realPeerModule(namespace);
  if (loaded === null) return null;
  if (required.some((key) => loaded[key] === undefined)) return null;
  return loaded;
}

/** `@earendil-works/pi-roam/v1/server` when installed; `null` headlessly. */
export const piRoamServerPeer: PiRoamServerPeerModules | null = loadPeerModule(
  piRoamServerModule,
  ["ServerRuntime", "Things"],
) as PiRoamServerPeerModules | null;

/** `@earendil-works/pi-roam/v1/sessions` when installed; `null` headlessly. */
export const piRoamSessionsPeer: PiRoamSessionsPeerModules | null = loadPeerModule(
  piRoamSessionsModule,
  ["SessionControl", "SessionWorkspace"],
) as PiRoamSessionsPeerModules | null;

/** `@earendil-works/pi-roam/v1/environments` when installed; `null` headlessly. */
export const piRoamEnvironmentsPeer: PiRoamEnvironmentsPeerModules | null = loadPeerModule(
  piRoamEnvironmentsModule,
  [],
) as PiRoamEnvironmentsPeerModules | null;

/** The peer `placedLocation` helper (`/v1/server/environments`), when present. */
const piRoamPlacedLocation: unknown = loadPeerModule(piRoamServerEnvironmentsModule, [
  "placedLocation",
])?.placedLocation;

/**
 * The `ServerRuntime` registry token (`pi.server-runtime` v1): the
 * real peer token when present, else the shared-by-name structural
 * stand-in (the same fallback pattern as `host.ts`).
 */
export const ServerRuntimeToken: unknown =
  piRoamServerPeer?.ServerRuntime ?? createRegistryToken("pi.server-runtime", 1);

/** The structural subset of a composed `ServerRuntime` value this adapter reads. */
export interface PiRoamServerRuntimeValue {
  readonly host?: { readonly root?: unknown } | undefined;
  readonly [field: string]: unknown;
}

export interface PiRoamSessionHostDeps {
  /** The served object's self: `registry(ServerRuntime)` + `get(Things)`. */
  self?: PartSelf | undefined;
  /**
   * Lazy `ServerRuntime` supplier, read at call time on every use
   * (matching Pi Roam's own `self.registry(ServerRuntime)` pattern):
   * the registry value may be unpopulated during factory setup and
   * may change on reload, so it is never snapshotted once. Wins over
   * the direct `runtime`/`serverRuntime` values and over
   * `self.registry(...)`. A supplier returning `undefined` (not yet
   * populated) falls through to those sources.
   */
  getServerRuntime?: (() => PiRoamServerRuntimeValue | undefined) | undefined;
  /** Explicit runtime value (tests); otherwise read lazily at use time. */
  runtime?: PiRoamServerRuntimeValue | undefined;
  /** Direct runtime value alias (tests); lower precedence than `getServerRuntime`. */
  serverRuntime?: PiRoamServerRuntimeValue | undefined;
  /**
   * Factory-window `self.get(OneThing, { kind: ThisDevice })` handle:
   * a direct fallback for local-machine resolution when the
   * runtime-root `OneThing` read cannot resolve (same shape as the
   * control contract's `(await ctx.get(OneThing, …)).thing.value`).
   */
  thisDeviceOneThing?: unknown;
  /** The Things reference (or its supplier); otherwise `self.get(Things, {})`. */
  things?: ContractReference | (() => ContractReference) | undefined;
  /** The peer `makeWorkspace` helper; otherwise `things.makeWorkspace(...)`. */
  makeWorkspaceFn?:
    | ((things: unknown, kind: unknown, args: Record<string, unknown>, ctx: unknown) => Promise<{ workspace: string }>)
    | undefined;
  /** Pi workspace id; otherwise resolved once via `things.pi({}, ctx)`. */
  piWorkspaceId?: string | undefined;
  /**
   * Machine id for folder locations, when explicitly configured.
   * Absent → resolved from the runtime (the seeded `ThisDevice` thing
   * via `OneThing`, the canonical server-side resolution); a folder
   * location with no resolvable machine fails loudly instead of
   * silently degrading to a scratch `location: null`.
   */
  machineId?: string | undefined;
  /** Local-machine resolution override (after `machineId`, before `OneThing`). */
  resolveMachineIdFn?: (() => Promise<string | undefined>) | undefined;
  /** Placed-folder helper override; defaults to the peer `placedLocation`. */
  placedLocationFn?:
    | ((parent: string, location: { machine: string; folder: string }, ctx: unknown) => Promise<{ machine: string; folder: string }>)
    | undefined;
  oneThingContract?: unknown;
  /** Kind name for the local machine thing; defaults to the peer `ThisDevice` name. */
  thisDeviceKindName?: string | undefined;
  /** Maker source (`by`); defaults to this plugin as trusted server code. */
  by?: unknown;
  /** Chord context supplier; defaults to the bridge background-context resolution. */
  context?: (() => unknown) | undefined;
  /** Root-scope runner override; defaults to `runtime.host.root(fn, ctx)`. */
  rootFn?: (<T>(fn: (root: any) => Promise<T>) => Promise<T>) | undefined;
  sessionControlContract?: unknown;
  /** `SessionStart` contract override (tests); defaults to the peer's. */
  sessionStartContract?: unknown;
  sessionWorkspaceKind?: unknown;
  workspaceContract?: unknown;
  thingsListContract?: unknown;
  agentContract?: unknown;
  agentKindName?: string | undefined;
  rootMainConversationKey?: string | undefined;
  /** Model name/choice → real `ModelChoice`; defaults to `piRoamModelChoice`. */
  modelChoice?: ((model: string | SessionModelChoice | null) => unknown) | undefined;
  /**
   * `ConversationChoice` contract override (tests); defaults to the
   * peer sessions module's. Absent → `sessionModelInfo` unavailable.
   */
  conversationChoiceContract?: unknown;
  /**
   * Session-model read override (tests/other hosts); wins over the
   * `ConversationChoice` read. Answers the raw host choice object.
   */
  sessionModelInfoFn?:
    | ((
        sessionId: string,
      ) => Promise<{ choice: SessionModelChoice | null; contextWindow?: number | null | undefined } | undefined>)
    | undefined;
  /**
   * Real context window for a model choice (tokens), when the host's
   * catalog can name one (PR #14 §4.2); overrides/extends the
   * best-effort catalog read. `undefined`/`null` = no window declared.
   */
  modelContextWindowFn?: ((choice: SessionModelChoice) => Promise<number | null | undefined> | number | null | undefined) | undefined;
  /**
   * Session archive override (tests/other hosts); wins over the
   * parent-`Workspace.archiveWorkspace` call.
   */
  archiveSessionFn?: ((sessionId: string) => Promise<void> | void) | undefined;
  /**
   * Run-summary read override for `SessionControl.answer` enrichment
   * (tests); defaults to the session workspace's `activity` summary
   * (`{ run, reason }` — the real `SessionSummary` the worker
   * reports), read through the Workspace contract.
   */
  sessionActivitySummaryFn?:
    | ((sessionId: string) => Promise<{ run?: unknown; reason?: unknown } | undefined>)
    | undefined;
  /** Session lookup override (tests/other hosts); otherwise Pi-children listing. */
  findSessionByNameFn?: ((name: string) => Promise<string | undefined> | string | undefined) | undefined;
}

/**
 * Validate an unknown value as a host model-choice object (PR #14
 * §1): a non-empty `provider` and `model` string pair, with an
 * optional non-empty `thinking` string. Anything else is `null`.
 */
export function normalizeSessionModelChoice(value: unknown): SessionModelChoice | null {
  if (value === null || typeof value !== "object") return null;
  const record = value as { provider?: unknown; model?: unknown; thinking?: unknown };
  if (typeof record.provider !== "string" || record.provider.trim().length === 0) return null;
  if (typeof record.model !== "string" || record.model.trim().length === 0) return null;
  return {
    provider: record.provider,
    model: record.model,
    ...(typeof record.thinking === "string" && record.thinking.trim().length > 0
      ? { thinking: record.thinking }
      : {}),
  };
}

/**
 * Default model mapping: a `provider/model` name becomes the real
 * `ModelChoice` `{ provider, model, thinking: "medium" }`; a host
 * model-choice OBJECT (the bound session's currently selected model,
 * PR #14 §1) passes through validated — never coerced to a display
 * string that this parse would drop. Anything else (or null) falls
 * back to the session defaults (`null`).
 */
export function piRoamModelChoice(model: string | SessionModelChoice | null): unknown {
  if (model === null || model === undefined) return null;
  if (typeof model === "object") {
    const choice = normalizeSessionModelChoice(model);
    if (choice === null) return null;
    return { provider: choice.provider, model: choice.model, thinking: choice.thinking ?? "medium" };
  }
  if (typeof model !== "string" || model.trim().length === 0) return null;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  return { provider: model.slice(0, slash), model: model.slice(slash + 1), thinking: "medium" };
}

function contractName(contract: unknown): string | undefined {
  return typeof (contract as { name?: unknown })?.name === "string"
    ? ((contract as { name: string }).name as string)
    : undefined;
}

/**
 * Read one watched member's current value defensively (PR #14 §1):
 * a chord watchable (`watch(ctx)` → `{ value }`, stopped after the
 * read), a plain `.value` holder, or the value itself — the shapes
 * vary by contract/version, so every host read funnels through here.
 */
async function readWatchedValue(holder: any, context: unknown): Promise<unknown> {
  if (holder === null || holder === undefined) return undefined;
  if (typeof holder.watch === "function") {
    // Member call on the holder (`this` = holder): real chord
    // watchables are `#private`-field classes, so a detached call
    // would throw. The one-shot watch is stopped (awaited) before
    // returning so it never leaks, and a throwing/rejecting stop is
    // swallowed so cleanup can never mask the value just read.
    const watched = await holder.watch(context);
    try {
      return watched?.value;
    } finally {
      try {
        await watched?.stop?.();
      } catch {
        // Safe cleanup only: the read above already succeeded.
      }
    }
  }
  if (typeof holder === "object" && "value" in holder) return holder.value;
  return holder;
}

function watchRows(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  const rows = (value as { rows?: unknown })?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

/**
 * Whether `error` is a released-handle failure (PR #20): a chord
 * handle captured from a Served instance that has since unmounted
 * rejects with a `ChordError` carrying `code: "released"` (message
 * e.g. `pi.things.things: ended` on Pi Roam 1.11) — older spellings
 * name it in the message (`pi.things.things: released`). Either
 * signal classifies it; anything else is not a release.
 */
export function isReleasedHandleError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  if (typeof error === "object" || typeof error === "function") {
    if ((error as { code?: unknown }).code === "released") return true;
  }
  const message =
    typeof error === "string"
      ? error
      : typeof (error as { message?: unknown })?.message === "string"
        ? ((error as { message: string }).message as string)
        : "";
  return /: released\b/.test(message);
}

/**
 * Synchronous released-state probe over one captured chord reference
 * (PR #20): reads `ref.state.value` (the watchable's current
 * `RefState`) WITHOUT calling any RPC method on the reference.
 * Definite release only: `ended`, or `failed` whose error (the
 * `error` field, or the real chord `cause.error` shape) is a
 * released-handle error. `loading`/`live`, a missing `state`, and a
 * throwing getter on a fake all read as NOT released, so test fakes
 * and older shapes keep reporting alive.
 */
function refStateLooksReleased(ref: unknown): boolean {
  try {
    if (ref === null || (typeof ref !== "object" && typeof ref !== "function")) return false;
    const holder = (ref as { state?: unknown }).state;
    if (holder === null || holder === undefined) return false;
    let stateVal: unknown;
    try {
      stateVal = (holder as { value?: unknown }).value;
    } catch {
      return false;
    }
    if (stateVal === null || typeof stateVal !== "object") {
      // Tolerate a bare RefState carried directly on `.state`.
      stateVal = holder;
    }
    if (stateVal === null || typeof stateVal !== "object") return false;
    const record = stateVal as { kind?: unknown; error?: unknown; cause?: unknown };
    if (record.kind === "ended") return true;
    if (record.kind === "failed") {
      if (isReleasedHandleError(record.error)) return true;
      const cause = record.cause as { error?: unknown } | null | undefined;
      if (isReleasedHandleError(cause?.error)) return true;
      if (isReleasedHandleError(cause)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Build the real Pi Roam `SessionHost` (see module header for the wiring). */
export function createPiRoamSessionHost(deps: PiRoamSessionHostDeps = {}): SessionHost {
  const self = deps.self;
  const ctx = (): object => {
    const supplied = deps.context?.();
    return supplied !== null && typeof supplied === "object"
      ? (supplied as object)
      : resolveBridgeContext(undefined);
  };
  const sessionControlContract =
    deps.sessionControlContract ?? piRoamSessionsPeer?.SessionControl;
  const sessionStartContract = deps.sessionStartContract ?? piRoamSessionsPeer?.SessionStart;
  const sessionWorkspaceKind =
    deps.sessionWorkspaceKind ?? piRoamSessionsPeer?.SessionWorkspace;
  const sessionKindName =
    contractName(sessionWorkspaceKind) ?? "pi.sessions.session";
  const workspaceContract =
    deps.workspaceContract ??
    ((piRoamPeer as unknown as { Workspace?: unknown } | null)?.Workspace);
  const thingsListContract =
    deps.thingsListContract ??
    ((piRoamPeer as unknown as { ThingsList?: unknown } | null)?.ThingsList);
  const agentKind = piRoamSessionsPeer?.AgentKind;
  const agentContract =
    deps.agentContract ??
    ((agentKind as { contract?: unknown } | undefined)?.contract ?? agentContractFallback(agentKind));
  const agentKindName =
    deps.agentKindName ?? contractName(agentKind) ?? "pi.sessions.agent";
  const rootMain =
    deps.rootMainConversationKey ??
    (typeof piRoamSessionsPeer?.ROOT_MAIN === "string" ? piRoamSessionsPeer.ROOT_MAIN : undefined);

  /**
   * The last machine/runtime resolution failure, surfaced in the
   * folder-binding error (never swallowed): a bare `catch {}` here hid
   * real faults (e.g. a detached `#private` host method, or a released
   * `PartSelf` registry getter) behind an opaque "no local machine id
   * resolvable" message. Declared before `readRuntime` so registry
   * getter failures are recorded there too.
   */
  let lastMachineIdError: string | undefined;

  // Read the ServerRuntime lazily on every use: the registry value may
  // not exist yet during factory setup (or may be replaced on reload),
  // so a one-time snapshot at construction could pin `undefined` (or a
  // stale runtime) forever. Precedence: the `getServerRuntime` getter
  // (the server facet's live registry handle), then a direct
  // `runtime`/`serverRuntime` value (tests), then
  // `self.registry(ServerRuntimeToken).value` read fresh here.
  const readRuntime = (): PiRoamServerRuntimeValue | undefined => {
    if (deps.getServerRuntime) {
      try {
        const supplied = deps.getServerRuntime();
        if (supplied !== undefined) return supplied;
      } catch (error) {
        // Recorded (not swallowed): a throwing getter usually means this
        // host's `PartSelf` was released — the folder-binding error and
        // the server's dead-host pruning both surface it. Fall through
        // to the direct/self sources below.
        lastMachineIdError = error instanceof Error ? error.message : String(error);
      }
    }
    if (deps.runtime !== undefined) return deps.runtime;
    if (deps.serverRuntime !== undefined) return deps.serverRuntime;
    if (self !== undefined) {
      try {
        return self.registry(ServerRuntimeToken).value as PiRoamServerRuntimeValue | undefined;
      } catch (error) {
        lastMachineIdError = error instanceof Error ? error.message : String(error);
        return undefined;
      }
    }
    return undefined;
  };

  const rootFn: <T>(fn: (root: any) => Promise<T>) => Promise<T> =
    deps.rootFn ??
    (async <T>(fn: (root: any) => Promise<T>): Promise<T> => {
      const runtime = readRuntime();
      const host = runtime?.host;
      if (!host || typeof host.root !== "function") {
        throw new Error(
          "Pi Roam server runtime unavailable: no ServerRuntime host.root to reach SessionControl",
        );
      }
      // Invoke as a member call on the host instance: real Chord
      // hosts are classes with `#private` fields, so a detached
      // `const root = host.root; root(...)` throws TypeError.
      return (host as { root: (run: (root: any) => Promise<T>, context: unknown) => Promise<T> }).root(
        fn,
        ctx(),
      );
    });

  const resolveThings = (): ContractReference => {
    if (typeof deps.things === "function") return (deps.things as () => ContractReference)();
    if (deps.things) return deps.things;
    const thingsContract = piRoamServerPeer?.Things;
    if (!self || thingsContract === undefined) {
      throw new Error("Pi Roam Things reference unavailable: no self.get(Things) in this host");
    }
    return self.get(thingsContract, {});
  };

  let cachedPiWorkspace: string | undefined = deps.piWorkspaceId;
  const piWorkspace = async (): Promise<string> => {
    if (cachedPiWorkspace !== undefined) return cachedPiWorkspace;
    const things = resolveThings();
    if (typeof things.pi !== "function") throw new Error("Pi Roam Things reference has no pi() method");
    // Member call on the Things reference (`this` = things): never
    // detach `things.pi` into a bare variable.
    const pi: unknown = await things.pi({}, ctx());
    if (typeof pi !== "string" || pi.length === 0) throw new Error("Pi workspace id unavailable from Things.pi");
    cachedPiWorkspace = pi;
    return pi;
  };

  const makeWorkspaceFn =
    deps.makeWorkspaceFn ??
    ((typeof piRoamServerPeer?.makeWorkspace === "function"
      ? (piRoamServerPeer.makeWorkspace as NonNullable<PiRoamSessionHostDeps["makeWorkspaceFn"]>)
      : undefined) as PiRoamSessionHostDeps["makeWorkspaceFn"]);

  const agentThingIds = new Map<string, string>();

  const oneThingContract = deps.oneThingContract ?? piRoamServerPeer?.OneThing;
  const thisDeviceKindName =
    deps.thisDeviceKindName ??
    contractName(piRoamEnvironmentsPeer?.ThisDevice) ??
    "pi.environments.this-device";
  let cachedMachineId: string | undefined = deps.machineId;

  /** Machine id from an `OneThing` reference's thing (`.value`, else a watched `.value`). */
  const machineIdFromThing = async (thing: any, watchContext: unknown): Promise<string | undefined> => {
    if (thing === null || thing === undefined) return undefined;
    if (typeof thing.value === "string") return thing.value.length > 0 ? thing.value : undefined;
    if (typeof thing.watch === "function") {
      const watched = await thing.watch(watchContext);
      try {
        const value: unknown = watched?.value;
        return typeof value === "string" && value.length > 0 ? value : undefined;
      } finally {
        try {
          await watched?.stop?.();
        } catch {
          // Same one-shot-watch cleanup rule as `readWatchedValue`.
        }
      }
    }
    return undefined;
  };

  /**
   * The local machine id, resolved the canonical server-side way: the
   * one seeded `ThisDevice` thing (`OneThing { kind: ThisDevice.name }`,
   * `""` when absent), reached through the server runtime root. An
   * explicit `machineId` dep or `resolveMachineIdFn` wins first; a
   * factory-window captured `thisDeviceOneThing` handle is the last
   * fallback. Every attempt's failure is recorded in
   * `lastMachineIdError` for the binding error message.
   */
  const resolveLocalMachineId = async (): Promise<string | undefined> => {
    if (cachedMachineId !== undefined) return cachedMachineId;
    let resolved: string | undefined;
    if (deps.resolveMachineIdFn) {
      try {
        resolved = await deps.resolveMachineIdFn();
      } catch (error) {
        lastMachineIdError = error instanceof Error ? error.message : String(error);
      }
    }
    if (resolved === undefined && oneThingContract !== undefined) {
      try {
        resolved = await rootFn(async (root) => {
          const ref = await root.get(oneThingContract, { kind: thisDeviceKindName });
          return machineIdFromThing(ref?.thing, root);
        });
      } catch (error) {
        lastMachineIdError = error instanceof Error ? error.message : String(error);
        resolved = undefined;
      }
    }
    if (resolved === undefined && deps.thisDeviceOneThing !== undefined) {
      try {
        const captured: any = await deps.thisDeviceOneThing;
        resolved = await machineIdFromThing(captured?.thing ?? captured, ctx());
      } catch (error) {
        lastMachineIdError = error instanceof Error ? error.message : String(error);
        resolved = undefined;
      }
    }
    if (resolved !== undefined) cachedMachineId = resolved;
    return resolved;
  };

  const placedLocationFn =
    deps.placedLocationFn ??
    (typeof piRoamPlacedLocation === "function"
      ? (piRoamPlacedLocation as NonNullable<PiRoamSessionHostDeps["placedLocationFn"]>)
      : undefined);

  return {
    async makeWorkspace(input) {
      const things = resolveThings();
      const pi = await piWorkspace();
      // Location semantics (docs/sessions.md): an OMITTED field inherits
      // the nearest session defaults; an explicit `null` means a blank
      // scratch folder on This device — never acceptable when a target
      // workspace directory was requested. Bind the folder instead.
      const sessionInput: Record<string, unknown> = {
        model: (deps.modelChoice ?? piRoamModelChoice)(input.model),
        shared: false,
      };
      if (typeof input.location === "string" && input.location.length > 0) {
        const machine = await resolveLocalMachineId();
        if (machine === undefined) {
          const suffix =
            lastMachineIdError !== undefined ? ` (last error: ${lastMachineIdError})` : "";
          throw new Error(
            `Cannot bind session "${input.name}" to workspace folder ${input.location}: ` +
              `no local machine id resolvable (ThisDevice via OneThing) and no machineId configured${suffix}`,
          );
        }
        let placed = { machine, folder: input.location };
        if (placedLocationFn) {
          try {
            // Real `placedLocation(workspace, location, ctx)` takes a
            // chord `Ctx` (it calls `ctx.get(MachineKeeper, {})`), NOT a
            // bare `Context`: passing `ctx()` here made every real call
            // throw on `.get` and silently fall back to the raw folder.
            // Run the placement inside the runtime root scope so the
            // helper receives that scope's Ctx, exactly as server code
            // with only a `ctx` does.
            placed =
              (await rootFn(async (root) => placedLocationFn(pi, placed, root))) ?? placed;
          } catch {
            // No root scope reachable, or placement refused: the make
            // commit still binds the raw folder on the local machine.
          }
        }
        sessionInput.location = { kind: "folder", location: placed };
      }
      const args: Record<string, unknown> = {
        workspace: pi,
        name: input.name,
        input: sessionInput,
        by: deps.by ?? { kind: "plugin", plugin: workbenchPlugin.name, name: "Workbench" },
      };
      let made: { workspace: string };
      if (makeWorkspaceFn) {
        made = await makeWorkspaceFn(things, sessionWorkspaceKind, args, ctx());
      } else {
        if (typeof things.makeWorkspace !== "function") {
          throw new Error("Pi Roam Things reference has no makeWorkspace() method");
        }
        // Member call on the Things reference (`this` = things).
        made = await things.makeWorkspace({ ...args, kind: sessionKindName }, ctx());
      }
      const workspace: unknown = (made as { workspace?: unknown })?.workspace;
      if (typeof workspace !== "string" || workspace.length === 0) {
        throw new Error(`Pi Roam makeWorkspace returned an invalid workspace id for session: ${input.name}`);
      }
      // A session workspace's id IS its session id (`sessionOf`).
      return { sessionId: workspace };
    },

    async findSessionByName(name) {
      if (deps.findSessionByNameFn) return deps.findSessionByNameFn(name);
      if (workspaceContract === undefined) return undefined;
      try {
        const pi = await piWorkspace();
        return await rootFn(async (root) => {
          const ref = await root.get(workspaceContract, { workspace: pi });
          const children = ref?.children;
          if (!children || typeof children.watch !== "function") return undefined;
          // Member call on the children holder (`this` = children).
          const watched = await children.watch(root);
          try {
            const row = watchRows(watched?.value).find(
              (candidate) =>
                candidate?.name === name &&
                (candidate.kind === undefined || candidate.kind === sessionKindName),
            );
            return typeof row?.workspace === "string" && row.workspace.length > 0
              ? row.workspace
              : undefined;
          } finally {
            watched?.stop?.();
          }
        });
      } catch {
        return undefined;
      }
    },

    sessionControl(sessionId) {
      if (sessionControlContract === undefined) return undefined;
      const control = async <T>(run: (ref: any, root: any) => Promise<T>): Promise<T> =>
        rootFn(async (root) => {
          const ref = await root.get(sessionControlContract, { session: sessionId });
          return run(ref, root);
        });
      const sessionControl: SessionControl = {
        send: (input) =>
          control(async (ref, root) => {
            const args: Record<string, unknown> = { text: input.text, author: input.author, requestId: input.requestId, whenBusy: input.whenBusy };
            if (input.conversation !== undefined) args.conversation = input.conversation;
            if (input.entry !== undefined) args.entry = input.entry;
            return ref.send(args, root);
          }),
        answer: (input) =>
          control(async (ref, root) => {
            const args: Record<string, unknown> = {};
            if (input?.conversation !== undefined) args.conversation = input.conversation;
            if (input?.entries !== undefined) args.entries = input.entries;
            const answer = await ref.answer(args, root);
            // PR #14 §1.3: real `SessionControl.answer` (Pi Roam 1.11)
            // reports only idle/working — a run that failed with
            // `no_model` reads as plain idle and the caller would poll
            // to its timeout. Enrich best-effort with the session
            // workspace's activity summary (`SessionSummary.run` /
            // `.reason`, which the worker reports from Durable's run
            // failure) so terminal failures surface immediately.
            // Enrichment failures never break the answer itself.
            if (
              answer !== null &&
              typeof answer === "object" &&
              (answer as { run?: unknown }).run === undefined &&
              (answer as { reason?: unknown }).reason === undefined &&
              workspaceContract !== undefined
            ) {
              try {
                const summary = deps.sessionActivitySummaryFn
                  ? await deps.sessionActivitySummaryFn(sessionId)
                  : await (async () => {
                      const workspaceRef = await root.get(workspaceContract, {
                        workspace: sessionId,
                      });
                      const activity = await readWatchedValue(workspaceRef?.activity, root);
                      const record = activity as { summary?: unknown } | null;
                      return (record?.summary ?? undefined) as
                        | { run?: unknown; reason?: unknown }
                        | undefined;
                    })();
                if (summary !== undefined) {
                  if (typeof summary.run === "string" && summary.run.length > 0) {
                    (answer as { run?: unknown }).run = summary.run;
                  }
                  if (typeof summary.reason === "string" && summary.reason.length > 0) {
                    (answer as { reason?: unknown }).reason = summary.reason;
                  }
                }
              } catch {
                // The plain answer stands; failure detection falls
                // back to the caller's idle-without-answer handling.
              }
            }
            return answer;
          }),
        stop: (input) =>
          control(async (ref, root) => {
            const args: Record<string, unknown> = {};
            if (input?.conversation !== undefined) args.conversation = input.conversation;
            return ref.stop(args, root);
          }),
      };
      return sessionControl;
    },

    sessionAgent(sessionId) {
      if (agentContract === undefined || thingsListContract === undefined) return undefined;
      return {
        async setCompaction(input) {
          let thing = agentThingIds.get(sessionId);
          if (thing === undefined) {
            thing = await rootFn(async (root) => {
              const listRef = await root.get(thingsListContract, {
                workspace: sessionId,
                kind: agentKindName,
                from: "",
              });
              const watched = await listRef.list.watch(root);
              try {
                const rows = watchRows(watched?.value).filter(
                  (row) => row?.hidden !== true && typeof row?.thing === "string",
                );
                const found = rows[rows.length - 1]?.thing as string | undefined;
                if (found === undefined) {
                  throw new Error(`No agent thing found for session: ${sessionId}`);
                }
                return found;
              } finally {
                watched?.stop?.();
              }
            });
            agentThingIds.set(sessionId, thing);
          }
          await rootFn(async (root) => {
            const ref = await root.get(agentContract, { workspace: sessionId, thing });
            return ref.setCompaction({ conversation: input.conversation, compaction: input.compaction }, root);
          });
        },
      };
    },

    /**
     * The session's currently selected model (PR #14 §1 + §4.2): the
     * main conversation's `ConversationChoice.model` read server-side
     * by key — the composer's picker choice, exactly as the host
     * holds it — plus the model's real `contextWindow` when a window
     * override/catalog read can name one. The choice object passes
     * through verbatim (validated only); never a display string.
     */
    async sessionModelInfo(sessionId) {
      if (deps.sessionModelInfoFn) return deps.sessionModelInfoFn(sessionId);
      const contract =
        deps.conversationChoiceContract ?? piRoamSessionsPeer?.ConversationChoice;
      if (contract === undefined || contract === null) return undefined;
      const conversation = deps.rootMainConversationKey ?? rootMain ?? "1";
      const choice = await rootFn(async (root) => {
        const ref = await root.get(contract, { session: sessionId, conversation });
        // PR #15: every real Chord `Reference<C>` exposes its own
        // lifecycle watchable on `ref.state` (`NativeWatchable<RefState>`:
        // `{ kind: "live" }`, `{ kind: "loading" }`, …), which SHADOWED
        // the contract when read first — the old code short-circuited
        // on `state !== undefined` and returned `null` on real Pi Roam
        // 1.10/1.11 every time. The contract's members are exposed
        // directly (`ref.model`, `ref.name`, `ref.archived`), so read
        // `ref.model` FIRST. Only when it is absent (`undefined`) fall
        // back to `ref.state`, and only when that object actually
        // carries a `"model"` property (legacy `{ model, name,
        // archived }` spelling, or a bare choice object) — a Chord
        // `RefState` such as `{ kind: "live" }` is never a model choice.
        const model = await readWatchedValue(ref?.model, root);
        let raw: unknown = model;
        if (model === undefined) {
          const state = await readWatchedValue(ref?.state, root);
          if (normalizeSessionModelChoice(state) !== null) {
            raw = state;
          } else if (
            state !== null &&
            typeof state === "object" &&
            "model" in (state as Record<string, unknown>)
          ) {
            raw = (state as { model?: unknown }).model;
          } else {
            raw = undefined;
          }
        }
        return normalizeSessionModelChoice(raw);
      });
      let contextWindow: number | undefined;
      if (choice !== null && deps.modelContextWindowFn) {
        try {
          const window = await deps.modelContextWindowFn(choice);
          if (window != null && Number.isFinite(window) && window > 0) {
            contextWindow = Math.floor(window);
          }
        } catch {
          contextWindow = undefined;
        }
      }
      return { choice, ...(contextWindow !== undefined ? { contextWindow } : {}) };
    },

    /**
     * Archive a session this plugin made (PR #14 §1.4): the session
     * workspace sits right below Pi, so the parent (Pi) workspace's
     * `archiveWorkspace({ workspace: sessionId, archived: true })`
     * retires it with everything in it — the real server-side way
     * (target §8/§9). Throws when no parent workspace contract or
     * method is reachable; the server's cleanup records that loudly
     * instead of leaving the failure silent.
     */
    async archiveSession(sessionId) {
      if (deps.archiveSessionFn) {
        await deps.archiveSessionFn(sessionId);
        return;
      }
      if (workspaceContract === undefined) {
        throw new Error(`Cannot archive session ${sessionId}: no Workspace contract available`);
      }
      const pi = await piWorkspace();
      await rootFn(async (root) => {
        const ref = await root.get(workspaceContract, { workspace: pi });
        if (typeof ref?.archiveWorkspace !== "function") {
          throw new Error("Cannot archive session: Pi workspace has no archiveWorkspace method");
        }
        await ref.archiveWorkspace({ workspace: sessionId, archived: true }, root);
      });
    },

    primaryConversationKey() {
      return rootMain;
    },

    /**
     * Wake a stopped session worker (QA Round 2): the same start
     * pass Pi Roam itself runs — `root.get(SessionStart, {session})`
     * held until the worker serves it, then released. Resolves once
     * the worker host is up; a no-op when the peer has no
     * `SessionStart` contract.
     */
    async wakeSession(
      sessionId: string,
      isComplete?: (() => Promise<boolean> | boolean) | undefined,
      options?: { timeoutMs?: number | undefined; pollMs?: number | undefined } | undefined,
    ) {
      if (sessionStartContract === undefined) return;
      const timeoutMs = options?.timeoutMs ?? 12_000;
      const pollMs = Math.max(1, options?.pollMs ?? 150);
      await rootFn(async (root) => {
        // Held until the worker serves SessionStart (it is up then)…
        // The handle stays in a named local for the whole callback
        // (QA Round 4): never discarded, so the reference — and the
        // root scope holding it — stays live until completion below.
        const handle = await root.get(sessionStartContract, { session: sessionId });
        if (!isComplete) {
          void handle;
          return;
        }
        // …and KEPT held inside this root scope while the woken
        // worker finishes (QA Round 3 P1 #1): releasing immediately
        // let Pi Roam tear the just-started worker down before its
        // first poll ran the rollover.
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          if (await Promise.resolve(isComplete()).catch(() => false)) break;
          if (Date.now() >= deadline) break;
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
        void handle;
      });
    },

    /**
     * Liveness for the server's dead-host pruning: this host is bound
     * to ONE Served instance's `PartSelf` (captured `Things`/`OneThing`
     * references and the `ServerRuntime` registry handle). Once that
     * instance unmounts, chord releases those handles and the host
     * must never be reused. Only plain ids are cached across calls
     * (`cachedPiWorkspace`, `cachedMachineId`, `agentThingIds` —
     * strings, not handles), so a live instance's host stays correct
     * for its whole lifetime.
     *
     * PR #20 — the registry probe alone is NOT a release signal on
     * real Chord: `self.registry(ServerRuntime)` keeps returning the
     * last/current host-wide runtime even after a Served instance
     * ends (verified against the real peer: the captured handle's
     * `.value` still yields the runtime after the instance ended,
     * while the captured `Things` reference's `state.value` flips to
     * `{ kind: "ended", error: { code: "released", … } }`). So this
     * probe checks the captured references' synchronous
     * `ref.state.value` IN ADDITION TO the registry getter:
     * - dead ONLY on a definite released/ended reference state
     *   (`ended`, or `failed` with a released error) — never on
     *   `loading`/`live`, a missing `state`, or a throwing fake
     *   getter (those keep reporting alive);
     * - the `getServerRuntime` getter throwing stays an additional
     *   dead signal (older shapes / a getter over a released handle).
     */
    isAlive() {
      // Captured reference states first (the signal that actually
      // flips on real Chord release). Read synchronously via
      // `ref.state.value` — never an RPC call on the reference.
      try {
        const things = resolveThings();
        if (refStateLooksReleased(things)) return false;
      } catch (error) {
        if (isReleasedHandleError(error)) return false;
        // A throwing resolver/getter on a fake or an older shape is
        // not a release signal: keep probing below.
      }
      if (deps.thisDeviceOneThing !== undefined && deps.thisDeviceOneThing !== null) {
        try {
          const captured: any = deps.thisDeviceOneThing;
          if (refStateLooksReleased(captured) || refStateLooksReleased(captured?.thing)) {
            return false;
          }
        } catch {
          // Same rule as above: a throwing getter keeps the host alive.
        }
      }
      // Probe ONLY the captured factory-window handle: reading its
      // `.value` at call time is the one registry access real chord
      // allows outside the factory (a fresh `self.registry()` call
      // there throws even while the instance is perfectly alive —
      // verified against real chord in the MF1/PR#8 suites). When
      // chord releases the instance, an older getter over the
      // captured handle throws "released" instead of yielding a
      // runtime; on current Chord the value remains readable, which
      // is why the reference-state probe above runs first.
      if (deps.getServerRuntime) {
        try {
          void deps.getServerRuntime();
        } catch {
          return false;
        }
      }
      return true;
    },
  };
}

function agentContractFallback(agentKind: unknown): unknown {
  // A thing-kind export shaped like its contract (name + fingerprint/kind).
  const name = contractName(agentKind);
  return name !== undefined ? agentKind : undefined;
}
