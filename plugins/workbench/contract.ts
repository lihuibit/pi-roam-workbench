// The plugin's shared API shapes: data only, every facet imports this.
// One canonical record per registry row; `agentsMdPath` is the single
// AGENTS.md field (null = absent), never a parallel boolean.

import type {
  BotSessionRecord,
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
] as const;

export type WorkbenchBridgeMethodName = (typeof WORKBENCH_BRIDGE_METHODS)[number];

/** The remote bridge contract token (real chord: `plugin("lihui.workbench").remote("bridge", { version: 1, params: { session }, hostAddress: Server(), methods… })`). */
export interface WorkbenchBridgeContractShape {
  readonly kind: "remote";
  readonly name: "lihui.workbench.bridge";
  readonly version: 1;
  /** The addressed object is keyed by the Bot's Pi Roam session. */
  readonly params: { readonly session: string };
  /** The contract lives on the server host (one per Pi). */
  readonly hostAddress: "server";
}

export const WorkbenchBridgeContract: WorkbenchBridgeContractShape = Object.freeze({
  kind: "remote",
  name: "lihui.workbench.bridge",
  version: 1,
  params: { session: "sessionId" },
  hostAddress: "server",
});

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
  };
}
