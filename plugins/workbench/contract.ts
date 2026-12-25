// The plugin's shared API shapes: data only, every facet imports this.
// One canonical record per registry row; `agentsMdPath` is the single
// AGENTS.md field (null = absent), never a parallel boolean.

import { markDeclaredContract } from "./host.ts";
import type {
  BotSessionRecord,
  DelegationRecord,
  DelegationRole,
  DelegationStatus,
  EpisodeCard,
  EventWindow,
  ListEpisodesInput,
  MemoryQueryInput,
  MemoryReadInput,
  MemorySearchInput,
  QueryResult,
  RenderedContext,
  SearchHit,
  StewardDecision,
  StewardInput,
  StewardOperationAction,
  StewardOperationState,
} from "../../packages/memory-core/src/index.ts";

export type { DelegationRecord, DelegationRole, DelegationStatus };

/** A registered project workspace (M1), as stored. */
export interface WorkspaceRecord {
  workspaceId: string;
  name: string;
  /** Absolute, normalized project directory. */
  dir: string;
  defaultDevModel: string | null;
  defaultReviewModel: string | null;
  /** `<dir>/AGENTS.md` when a file exists there, else null. Path only: contents are never copied. */
  agentsMdPath: string | null;
}

/** A registered Bot (M2), as stored. */
export interface BotRecord {
  botId: string;
  name: string;
  role: string;
  workspaceId: string;
  mainModel: string | null;
  reflectModel: string | null;
  /** The Bot's long-lived Pi Roam session id, once bound. */
  sessionId: string | null;
}

export interface RegisterWorkspaceInput {
  workspaceId: string;
  name: string;
  dir: string;
  defaultDevModel?: string | null;
  defaultReviewModel?: string | null;
}

/** Partial patch: `undefined` leaves a field unchanged; `null` clears a model. */
export interface UpdateWorkspaceInput {
  name?: string;
  dir?: string;
  defaultDevModel?: string | null;
  defaultReviewModel?: string | null;
}

export interface RegisterBotInput {
  botId: string;
  name: string;
  role?: string;
  workspaceId: string;
  mainModel?: string | null;
  reflectModel?: string | null;
  sessionId?: string | null;
}

/** Partial patch: `undefined` leaves a field unchanged; rebinding `workspaceId`/`sessionId` is validated. */
export interface UpdateBotInput {
  name?: string;
  role?: string;
  workspaceId?: string;
  mainModel?: string | null;
  reflectModel?: string | null;
  sessionId?: string | null;
}

// ---------------------------------------------------------------------------
// Worker <-> server bridge (PR-4). `events.sqlite` and `registry.sqlite`
// are written exclusively by the server facet: a worker never opens either
// database read-write. Every memory read/write, context render, and
// steward persistence step crosses this typed bridge. Ownership is
// resolved by `sessionId` (reverse lookup in the registry): a worker
// proves which Bot it is by the Pi Roam session it runs in, never by a
// caller-supplied `botId` claim, and the server derives the bound
// `workspaceId` from that record.
// ---------------------------------------------------------------------------

/** The read-only memory tools plus the one appending tool, in registration order. */
export const MEMORY_TOOL_NAMES = [
  "memory_search",
  "memory_read",
  "memory_episodes",
  "memory_query",
  "memory_bookmark",
] as const;

export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number];

/** `memory_bookmark` input: append a note (optionally anchored to an event). */
export interface MemoryBookmarkInput {
  note: string;
  event_id?: number | null | undefined;
}

export interface MemoryBookmarkResult {
  bookmarkEventId: number;
}

export type MemoryToolInput =
  | MemorySearchInput
  | MemoryReadInput
  | ListEpisodesInput
  | MemoryQueryInput
  | MemoryBookmarkInput;

export type MemoryToolResult =
  | SearchHit[]
  | EventWindow
  | EpisodeCard[]
  | QueryResult
  | MemoryBookmarkResult;

/**
 * One rendered memory context for a Bot request: the memory-core context
 * triple plus the steward coordinates it was rendered at. Within one
 * `epoch`, `staticPrefix` and `epochSnapshot` are byte-for-byte stable;
 * only `deltaTail` moves until `epoch` increments.
 */
export interface RenderedBotContext extends RenderedContext {
  botId: string;
  workspaceId: string;
  part: number;
  epoch: number;
}

/** A Bot resolved by its Pi Roam session id (registry reverse lookup). */
export interface ResolvedBot {
  botId: string;
  workspaceId: string;
  sessionId: string;
}

/** Claim (or adopt/resume) the Bot's single in-flight steward operation. */
export interface StewardOperationClaimInput {
  action: StewardOperationAction;
  reason?: string | null | undefined;
  /** Resume token of an operation this caller already claimed and executed locally. */
  operationId?: string | null | undefined;
  /** Lease owner (stable per worker instance); a restarted worker takes over after expiry. */
  ownerToken?: string | null | undefined;
  /** Lease duration in ms; defaults server-side. */
  leaseMs?: number | null | undefined;
}

/** Persist that the worker locally executed reset()/compact() for an operation, before completion. */
export interface MarkStewardOperationExecutedInput {
  operationId: string;
}

/** Release a failed in-flight operation so a retry can claim afresh (no epoch/part change). */
export interface ReleaseStewardOperationInput {
  operationId: string;
  reason?: string | null | undefined;
}

/** The outcome of a steward operation claim. */
export interface StewardOperationClaim {
  operationId: string;
  action: StewardOperationAction;
  state: StewardOperationState;
  /** True when this caller owns execution of the operation. */
  granted: boolean;
  epoch: number;
  part: number;
}

/** Completion of an in-place compaction the worker executed locally. Idempotent by `operationId`. */
export interface CompleteCompactionInput {
  operationId: string;
  decision: StewardDecision;
  /** Post-compaction context size; recorded as the steward recheck-gate base. */
  tokensAfter?: number | null | undefined;
}

/** Completion of a rollover the worker executed locally via `conversation.reset`. Idempotent by `operationId`. */
export interface CompleteRolloverInput {
  operationId: string;
  decision: StewardDecision;
}

// ---------------------------------------------------------------------------
// Bot-to-agent delegation (PR-5). Every call is scoped by the calling
// Bot's `sessionId` (server reverse-resolves `(botId, workspaceId)`);
// delegation rows are only ever visible to their owning Bot.
// ---------------------------------------------------------------------------

/** The delegation tools registered alongside the memory tools, in registration order. */
export const DELEGATION_TOOL_NAMES = [
  "delegate_to_agent",
  "check_delegation",
  "cancel_delegation",
] as const;

export type DelegationToolName = (typeof DELEGATION_TOOL_NAMES)[number];

/** `delegate_to_agent` input. `workspaceId` defaults to the Bot's bound workspace. */
export interface DelegateToAgentInput {
  workspaceId?: string | null | undefined;
  role: DelegationRole;
  brief: string;
  /** Explicit model; else the workspace role default, else the Bot's main model. */
  model?: string | null | undefined;
}

/** `check_delegation` input: one `execId`, or a recent list when omitted. */
export interface CheckDelegationInput {
  execId?: string | null | undefined;
  limit?: number | null | undefined;
}

/** `cancel_delegation` input. */
export interface CancelDelegationInput {
  execId: string;
}

/**
 * The Bot-facing view of one delegation: status/role/workspace, the
 * execution session link, `[#e…]` anchors for the brief and result
 * events, whether the concise summary was delivered, and a concise
 * summary (never raw logs/diffs). `error` carries the last dispatch /
 * delivery failure when a `creating`/undelivered row is awaiting
 * recovery, so the Bot can see why it is still pending.
 */
export interface DelegationView {
  execId: string;
  botId: string;
  botSession: string;
  workspaceId: string;
  execSession: string | null;
  role: DelegationRole;
  status: DelegationStatus;
  briefEvent: number;
  resultEvent: number | null;
  briefAnchor: string;
  resultAnchor: string | null;
  requestId: string;
  delivered: boolean;
  dispatchedPart: number;
  createdAt: number;
  endedAt: number | null;
  summary: string;
  error: string | null;
}

/** `delegate_to_agent` / `cancel_delegation` result: the delegation's current view. */
export type DelegationResult = DelegationView;

/** `check_delegation` result: the single delegation, or the calling Bot's recent list. */
export interface CheckDelegationResult {
  delegation: DelegationView | null;
  delegations: DelegationView[];
}

/** The typed worker -> server bridge; implemented by `WorkbenchServer`. Every call is scoped by `sessionId`. */
export interface WorkbenchBridge {
  resolveBot(sessionId: string): Promise<ResolvedBot>;
  botSession(sessionId: string): Promise<BotSessionRecord>;
  renderContext(sessionId: string): Promise<RenderedBotContext>;
  memoryTool(sessionId: string, tool: MemoryToolName, input: MemoryToolInput): Promise<MemoryToolResult>;
  evaluateSteward(sessionId: string, input: StewardInput): Promise<StewardDecision>;
  claimStewardOperation(sessionId: string, input: StewardOperationClaimInput): Promise<StewardOperationClaim>;
  markStewardOperationExecuted(sessionId: string, input: MarkStewardOperationExecutedInput): Promise<BotSessionRecord>;
  releaseStewardOperation(sessionId: string, input: ReleaseStewardOperationInput): Promise<BotSessionRecord>;
  completeCompaction(sessionId: string, input: CompleteCompactionInput): Promise<BotSessionRecord>;
  completeRollover(sessionId: string, input: CompleteRolloverInput): Promise<BotSessionRecord>;
  delegateToAgent(sessionId: string, input: DelegateToAgentInput): Promise<DelegationResult>;
  checkDelegation(sessionId: string, input: CheckDelegationInput): Promise<CheckDelegationResult>;
  cancelDelegation(sessionId: string, input: CancelDelegationInput): Promise<DelegationResult>;
}

// ---------------------------------------------------------------------------
// The formal cross-process contract (QA round 3). Server and worker run in
// separate processes in Pi Roam, so the bridge cannot be a shared in-memory
// value: it is a remote chord contract, served by the server facet
// (`host.serve`) and called from the worker through a reference
// (`self.get(contract, { session })`). Like real chord contracts it is
// identified by kind + name + version (`lihui.workbench.bridge`, v1 — the
// plugin maker's `remote("bridge", …)` spelling), addressed by its
// `session` param, and hosted on the server host. Every method takes one
// args object carrying `sessionId` plus the bridge input, and the chord
// context as the second argument; results are JSON values.
// ---------------------------------------------------------------------------

/**
 * The optional `@earendil-works/pi-roam` peer surface used to declare
 * contracts through the REAL chord APIs at module evaluation time
 * (top-level await, so declarations resolve synchronously before any
 * facet `setup` runs when the peer is installed in the host). Loaded
 * by variable-specifier dynamic import: the peer is never a runtime
 * dependency, and standalone headless tests (peer absent) fall back
 * to the marked structural contract shape below.
 */
export interface PiRoamPeerModules {
  plugin(name: string): {
    remote(name: string, declaration: Record<string, unknown>): unknown;
    local(name: string, declaration: Record<string, unknown>): unknown;
    registry(name: string, declaration: Record<string, unknown>): unknown;
    id(short: string): string;
  };
  Server(): unknown;
  /** The peer's background chord context; real remote calls reject a plain `{}`. */
  BACKGROUND_CONTEXT?: unknown;
  method(...args: any[]): unknown;
  obj(properties: Record<string, unknown>): unknown;
  str(): unknown;
  opt(schema: unknown): unknown;
  unknown(): unknown;
}

async function loadPiRoamPeer(): Promise<PiRoamPeerModules | null> {
  try {
    const specifier = "@earendil-works/pi-roam/v1";
    const loaded = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
    if (
      typeof loaded.plugin !== "function" ||
      typeof loaded.Server !== "function" ||
      typeof loaded.method !== "function" ||
      typeof loaded.obj !== "function" ||
      typeof loaded.str !== "function"
    ) {
      return null;
    }
    return loaded as unknown as PiRoamPeerModules;
  } catch {
    return null;
  }
}

/** The peer modules when `@earendil-works/pi-roam` is installed; `null` headlessly. */
export const piRoamPeer: PiRoamPeerModules | null = await loadPiRoamPeer();

/**
 * True for a real chord context: peer contexts (`BaseContext` subclasses,
 * `CallContext`) expose `value(key)`; a plain `{}` does not, and real
 * chord remote calls reject it (`this[#parent].value is not a function`)
 * when deriving the call context.
 */
export function isChordContext(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { value?: unknown }).value === "function"
  );
}

/**
 * The peer's `BACKGROUND_CONTEXT`, resolved at module evaluation like the
 * other peer exports; `undefined` when the peer is absent (standalone).
 */
export const backgroundContext: object | undefined =
  piRoamPeer !== null && isChordContext(piRoamPeer.BACKGROUND_CONTEXT)
    ? (piRoamPeer.BACKGROUND_CONTEXT as object)
    : undefined;

/**
 * The context for a bridge remote call: the candidate (active hook/tool
 * context, or an explicit supplier value) when it is a valid chord
 * context, else the peer's `BACKGROUND_CONTEXT` — never a bare `{}` when
 * the real peer is loaded. `{}` is returned only in standalone fallback.
 */
export function resolveBridgeContext(candidate?: unknown): object {
  if (isChordContext(candidate)) return candidate as object;
  return backgroundContext ?? {};
}

/** The bridge contract's method names, in interface order. */
export const WORKBENCH_BRIDGE_METHODS = [
  "resolveBot",
  "botSession",
  "renderContext",
  "memoryTool",
  "evaluateSteward",
  "claimStewardOperation",
  "markStewardOperationExecuted",
  "releaseStewardOperation",
  "completeCompaction",
  "completeRollover",
  "delegateToAgent",
  "checkDelegation",
  "cancelDelegation",
] as const;

export type WorkbenchBridgeMethodName = (typeof WORKBENCH_BRIDGE_METHODS)[number];

/**
 * The remote bridge contract token. Declared through the real peer
 * when present:
 * `plugin("lihui.workbench").remote("bridge", { version: 1, params: { session }, hostAddress: () => Server(), methods: { …all 13 } })`
 * — registered in chord's own contract registry, so real `setUp` /
 * `contractData` accept it. Headlessly (peer absent) a structurally
 * identical fallback is declared and marked in the local declared-set:
 * `hostAddress` is a function and all 13 methods are declared, so
 * `FakeFacetHost` accepts it and rejects hand-built copies.
 */
export interface WorkbenchBridgeContractShape {
  readonly kind: "remote";
  readonly name: "lihui.workbench.bridge";
  readonly version: 1;
  /** The addressed object is keyed by the Bot's Pi Roam session. */
  readonly params: { readonly session: unknown };
  /** The contract lives on the server host (one per Pi): `() => Server()`. */
  readonly hostAddress: (params: { readonly session: string }) => unknown;
  /** All 13 bridge methods, declared. */
  readonly methods: Readonly<Record<WorkbenchBridgeMethodName, unknown>>;
}

function declareBridgeContract(): WorkbenchBridgeContractShape {
  if (piRoamPeer) {
    const { method, obj, opt, str, unknown } = piRoamPeer;
    const args = (): unknown =>
      obj({ sessionId: str(), tool: opt(str()), input: opt(unknown()) });
    const methods = {
      resolveBot: method(args()),
      botSession: method(args()),
      renderContext: method(args()),
      memoryTool: method(args()),
      evaluateSteward: method(args()),
      claimStewardOperation: method(args()),
      markStewardOperationExecuted: method(args()),
      releaseStewardOperation: method(args()),
      completeCompaction: method(args()),
      completeRollover: method(args()),
      delegateToAgent: method(args()),
      checkDelegation: method(args()),
      cancelDelegation: method(args()),
    };
    return piRoamPeer.plugin("lihui.workbench").remote("bridge", {
      version: 1,
      params: { session: str() },
      hostAddress: () => piRoamPeer.Server(),
      methods,
    }) as WorkbenchBridgeContractShape;
  }
  const methods = Object.fromEntries(
    WORKBENCH_BRIDGE_METHODS.map((name) => [
      name,
      { args: { sessionId: "string" }, result: "unknown" },
    ]),
  ) as Record<WorkbenchBridgeMethodName, unknown>;
  return markDeclaredContract({
    kind: "remote",
    name: "lihui.workbench.bridge",
    version: 1,
    params: { session: "sessionId" },
    hostAddress: () => ({ kind: "server", params: {}, key: "server" }),
    methods,
  });
}

export const WorkbenchBridgeContract: WorkbenchBridgeContractShape = declareBridgeContract();

/** One bridge call's wire args: the scoped `sessionId` plus the method input fields. */
export type WorkbenchBridgeCallArgs = { sessionId: string; [field: string]: unknown };

/** A contract reference's call shape for the bridge (see `ContractReference` in host.ts). */
export type WorkbenchBridgeReference = Record<
  WorkbenchBridgeMethodName,
  (args: WorkbenchBridgeCallArgs, context: object) => Promise<unknown>
>;

/**
 * Build a `WorkbenchBridge` client over a contract reference: each bridge
 * method becomes one remote call `reference.<method>({ sessionId, …input }, context())`,
 * across the process boundary in production, in-process in tests.
 */
export function createWorkbenchBridgeClient(
  reference: WorkbenchBridgeReference,
  context: () => object,
): WorkbenchBridge {
  const call = async <T,>(method: WorkbenchBridgeMethodName, args: WorkbenchBridgeCallArgs): Promise<T> =>
    (await reference[method](args, context())) as T;
  return {
    resolveBot: (sessionId) => call("resolveBot", { sessionId }),
    botSession: (sessionId) => call("botSession", { sessionId }),
    renderContext: (sessionId) => call("renderContext", { sessionId }),
    memoryTool: (sessionId, tool, input) => call("memoryTool", { sessionId, tool, input }),
    evaluateSteward: (sessionId, input) => call("evaluateSteward", { sessionId, input }),
    claimStewardOperation: (sessionId, input) => call("claimStewardOperation", { sessionId, input }),
    markStewardOperationExecuted: (sessionId, input) =>
      call("markStewardOperationExecuted", { sessionId, input }),
    releaseStewardOperation: (sessionId, input) => call("releaseStewardOperation", { sessionId, input }),
    completeCompaction: (sessionId, input) => call("completeCompaction", { sessionId, input }),
    completeRollover: (sessionId, input) => call("completeRollover", { sessionId, input }),
    delegateToAgent: (sessionId, input) => call("delegateToAgent", { sessionId, input }),
    checkDelegation: (sessionId, input) => call("checkDelegation", { sessionId, input }),
    cancelDelegation: (sessionId, input) => call("cancelDelegation", { sessionId, input }),
  };
}
