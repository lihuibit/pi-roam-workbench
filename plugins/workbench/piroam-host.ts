// The real Pi Roam 1.11.0 `SessionHost` adapter for the production
// server facet. Built from the peer's server/sessions modules
// (`@earendil-works/pi-roam/v1/server` + `/v1/sessions`, loaded by
// variable-specifier dynamic import — the peer stays OPTIONAL with
// zero runtime dependencies, exactly like `contract.ts`):
//
// - `makeWorkspace` is the peer's trusted-server helper
//   `makeWorkspace(things, SessionWorkspace, { workspace, name,
//   input: { model, location, shared }, by }, ctx)`, made right below
//   the Pi workspace (`things.pi`), by this plugin; a session's
//   workspace id IS its session id.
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

import { piRoamPeer, resolveBridgeContext } from "./contract.ts";
import {
  createRegistryToken,
  type ContractReference,
  type PartSelf,
  type SessionControl,
  type SessionHost,
} from "./host.ts";
import { workbenchPlugin } from "./plugin.ts";

/** The peer `/v1/server` surface this adapter uses (null when the peer is absent). */
export interface PiRoamServerPeerModules {
  ServerRuntime: unknown;
  Things: unknown;
  makeWorkspace?: unknown;
}

/** The peer `/v1/sessions` surface this adapter uses (null when the peer is absent). */
export interface PiRoamSessionsPeerModules {
  SessionControl: unknown;
  SessionWorkspace: unknown;
  AgentKind?: unknown;
  ROOT_MAIN?: unknown;
}

async function loadPeerModule(
  specifier: string,
  required: string[],
): Promise<Record<string, unknown> | null> {
  try {
    const loaded = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
    if (required.some((key) => loaded[key] === undefined)) return null;
    return loaded;
  } catch {
    return null;
  }
}

/** `@earendil-works/pi-roam/v1/server` when installed; `null` headlessly. */
export const piRoamServerPeer: PiRoamServerPeerModules | null = (await loadPeerModule(
  "@earendil-works/pi-roam/v1/server",
  ["ServerRuntime", "Things"],
)) as PiRoamServerPeerModules | null;

/** `@earendil-works/pi-roam/v1/sessions` when installed; `null` headlessly. */
export const piRoamSessionsPeer: PiRoamSessionsPeerModules | null = (await loadPeerModule(
  "@earendil-works/pi-roam/v1/sessions",
  ["SessionControl", "SessionWorkspace"],
)) as PiRoamSessionsPeerModules | null;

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
  /** Explicit runtime value (tests); otherwise read from `self` at use time. */
  runtime?: PiRoamServerRuntimeValue | undefined;
  /** The Things reference (or its supplier); otherwise `self.get(Things, {})`. */
  things?: ContractReference | (() => ContractReference) | undefined;
  /** The peer `makeWorkspace` helper; otherwise `things.makeWorkspace(...)`. */
  makeWorkspaceFn?:
    | ((things: unknown, kind: unknown, args: Record<string, unknown>, ctx: unknown) => Promise<{ workspace: string }>)
    | undefined;
  /** Pi workspace id; otherwise resolved once via `things.pi({}, ctx)`. */
  piWorkspaceId?: string | undefined;
  /** Machine id for folder locations; absent → session-default locations (`null`). */
  machineId?: string | undefined;
  /** Maker source (`by`); defaults to this plugin as trusted server code. */
  by?: unknown;
  /** Chord context supplier; defaults to the bridge background-context resolution. */
  context?: (() => unknown) | undefined;
  /** Root-scope runner override; defaults to `runtime.host.root(fn, ctx)`. */
  rootFn?: (<T>(fn: (root: any) => Promise<T>) => Promise<T>) | undefined;
  sessionControlContract?: unknown;
  sessionWorkspaceKind?: unknown;
  workspaceContract?: unknown;
  thingsListContract?: unknown;
  agentContract?: unknown;
  agentKindName?: string | undefined;
  rootMainConversationKey?: string | undefined;
  /** Model name → real `ModelChoice`; defaults to `piRoamModelChoice`. */
  modelChoice?: ((model: string | null) => unknown) | undefined;
  /** Session lookup override (tests/other hosts); otherwise Pi-children listing. */
  findSessionByNameFn?: ((name: string) => Promise<string | undefined> | string | undefined) | undefined;
}

/**
 * Default model-name mapping: a `provider/model` name becomes the
 * real `ModelChoice` `{ provider, model, thinking: "medium" }`;
 * anything else (or null) falls back to the session defaults (`null`).
 */
export function piRoamModelChoice(model: string | null): unknown {
  if (!model) return null;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  return { provider: model.slice(0, slash), model: model.slice(slash + 1), thinking: "medium" };
}

function contractName(contract: unknown): string | undefined {
  return typeof (contract as { name?: unknown })?.name === "string"
    ? ((contract as { name: string }).name as string)
    : undefined;
}

function watchRows(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  const rows = (value as { rows?: unknown })?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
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

  const rootFn: <T>(fn: (root: any) => Promise<T>) => Promise<T> =
    deps.rootFn ??
    (async <T>(fn: (root: any) => Promise<T>): Promise<T> => {
      let runtime = deps.runtime;
      if (runtime === undefined && self !== undefined) {
        try {
          runtime = self.registry(ServerRuntimeToken).value as PiRoamServerRuntimeValue | undefined;
        } catch {
          runtime = undefined;
        }
      }
      const root = runtime?.host?.root;
      if (typeof root !== "function") {
        throw new Error(
          "Pi Roam server runtime unavailable: no ServerRuntime host.root to reach SessionControl",
        );
      }
      return (root as (run: (root: any) => Promise<T>, context: unknown) => Promise<T>)(fn, ctx());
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
    const piFn = things.pi;
    if (typeof piFn !== "function") throw new Error("Pi Roam Things reference has no pi() method");
    const pi: unknown = await piFn({}, ctx());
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

  return {
    async makeWorkspace(input) {
      const things = resolveThings();
      const pi = await piWorkspace();
      const args: Record<string, unknown> = {
        workspace: pi,
        name: input.name,
        input: {
          model: (deps.modelChoice ?? piRoamModelChoice)(input.model),
          location: deps.machineId
            ? { kind: "folder", location: { machine: deps.machineId, folder: input.location } }
            : null,
          shared: false,
        },
        by: deps.by ?? { kind: "plugin", plugin: workbenchPlugin.name, name: "Workbench" },
      };
      let made: { workspace: string };
      if (makeWorkspaceFn) {
        made = await makeWorkspaceFn(things, sessionWorkspaceKind, args, ctx());
      } else {
        const makeFn = things.makeWorkspace;
        if (typeof makeFn !== "function") throw new Error("Pi Roam Things reference has no makeWorkspace() method");
        made = await makeFn({ ...args, kind: sessionKindName }, ctx());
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
          const watch = ref?.children?.watch;
          if (typeof watch !== "function") return undefined;
          const watched = await watch.call(ref.children, root);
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
            return ref.answer(args, root);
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

    primaryConversationKey() {
      return rootMain;
    },
  };
}

function agentContractFallback(agentKind: unknown): unknown {
  // A thing-kind export shaped like its contract (name + fingerprint/kind).
  const name = contractName(agentKind);
  return name !== undefined ? agentKind : undefined;
}
