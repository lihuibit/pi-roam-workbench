// The plugin's shared API shapes: data only, every facet imports this.
// One canonical record per registry row; `agentsMdPath` is the single
// AGENTS.md field (null = absent), never a parallel boolean.

import * as piRoamV1 from "@earendil-works/pi-roam/v1";
import { markDeclaredContract } from "./host.ts";
import type {
  ConventionLayer,
  PendingCheck,
  BotSessionRecord,
  DelegationRecord,
  DelegationRole,
  DelegationStatus,
  EpisodeCard,
  EventRecord,
  EventWindow,
  ListEpisodesInput,
  MemoryQueryInput,
  MemoryReadInput,
  MemorySearchInput,
  QueryResult,
  ReflectionStatus,
  RenderedContext,
  SearchHit,
  StewardDecision,
  StewardInput,
  StewardOperationAction,
  StewardOperationState,
  ProhibitionVerdict,
  ToolProhibitionInvocation,
} from "../../packages/memory-core/src/index.ts";

export type { ProhibitionVerdict, ToolProhibitionInvocation };

export type { ConventionLayer, DelegationRecord, DelegationRole, DelegationStatus, EventRecord, PendingCheck, ReflectionStatus };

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

/**
 * A first-class Workspace Agent Session (PR #10), as stored: a real Pi
 * Roam session created directly under a Workspace's local directory,
 * independent of any Bot. `kind` is always `"agent"` here — Bot-
 * delegated Worker Sessions are delegations, surfaced through the
 * unified list view below, never as rows of this table.
 */
export interface WorkspaceSessionRecord {
  sessionRecordId: string;
  workspaceId: string;
  /** The Pi Roam session id, once the host created it; null only mid-creation. */
  sessionId: string | null;
  /** User-given title, or null (the UI names it in the active locale). */
  title: string | null;
  status: "active" | "archived";
  createdAt: number;
  /** The Bot this session was handed off to for follow-up, once handed off. */
  handedOffToBotId: string | null;
}

export interface RegisterWorkspaceSessionInput {
  sessionRecordId: string;
  workspaceId: string;
  title?: string | null | undefined;
  sessionId?: string | null | undefined;
}

/** `createWorkspace` input: a Workspace alone (no Bot required). */
export type CreateWorkspaceInput = RegisterWorkspaceInput;

/**
 * `createBot` input: bind a Bot to an existing Workspace
 * (`bot.workspaceId`), optionally creating that Workspace in the same
 * call (`workspace`, whose id must match `bot.workspaceId` when both
 * are given). Registration of everything this call created rolls back
 * when Bot-session creation fails.
 */
export interface CreateBotInput {
  bot: RegisterBotInput;
  workspace?: RegisterWorkspaceInput | null | undefined;
}

/** `createWorkspaceAgentSession` input; the server mints the record id when omitted. */
export interface CreateWorkspaceAgentSessionInput {
  workspaceId: string;
  title?: string | null | undefined;
  sessionRecordId?: string | null | undefined;
}

/** `handOffAgentSessionToBot` input: an explicit Bot, or null/omitted to pick the Workspace's first Bot. */
export interface HandOffAgentSessionInput {
  sessionRecordId: string;
  botId?: string | null | undefined;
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

/**
 * One captured Bot-session event (PR-12): a real user message, a Bot
 * reply, a tool call, or a tool result, extracted by the worker from
 * the durable conversation and appended by the server (sole writer)
 * with secret redaction and dedupe-key idempotency. The worker
 * supplies no bot/workspace identity — the server derives both from
 * the calling `sessionId` and stamps its own session id.
 */
export interface CapturedBotEventInput {
  actor: "user" | "bot";
  kind: "message" | "tool_call" | "tool_result";
  content: string;
  /** ISO-8601 message time when the host provides one. */
  ts?: string | null | undefined;
  /** Stable idempotency key (tool-call id or session+time+hash). */
  dedupeKey?: string | null | undefined;
  meta?: Record<string, unknown> | undefined;
}

/** `captureEvents` batches appended events (bounded per call server-side). */
export interface CaptureBotEventsInput {
  events: CapturedBotEventInput[];
}

export interface CaptureBotEventsResult {
  /** Rows newly written by this call. */
  captured: number;
  /** Events whose dedupe key was already on disk (no duplicate written). */
  duplicates: number;
  /** Events refused as malformed (bad actor/kind/content/key). */
  skipped: number;
  eventIds: number[];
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
 * `update_bot_profile` input: the Bot may change only its own name
 * and/or profile (the registry `role` text) — never conventions.
 * `null`/`undefined` leaves a field unchanged; an empty patch is refused.
 */
export interface BotProfileInput {
  name?: string | null | undefined;
  profile?: string | null | undefined;
}

/** The Bot's identity after a profile update (session-scoped view). */
export interface BotProfileView {
  botId: string;
  name: string;
  /** The stored profile text (registry `role`), verbatim. */
  profile: string;
  workspaceId: string;
}

/** The profile tool registered alongside the memory tools. */
export const BOT_PROFILE_TOOL_NAMES = ["update_bot_profile"] as const;

export type BotProfileToolName = (typeof BOT_PROFILE_TOOL_NAMES)[number];

/**
 * One rendered memory context for a Bot request: the memory-core context
 * plus the steward coordinates it was rendered at. `staticPrefix`
 * (identity + three-layer conventions) is recomputed on every render,
 * so profile/convention saves apply on the next request; within one
 * `epoch`, `epochSnapshot` is byte-for-byte stable and only
 * `deltaTail` moves until `epoch` increments.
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
  /** Durable entry anchor where the closed part ends (PR-13 P2-5), when the worker could read it. */
  endEntry?: string | null | undefined;
  /** Durable entry anchor where the new part starts (the reset handoff entry). */
  startEntry?: string | null | undefined;
  /**
   * Post-rollover context size measured by the worker from the reset
   * conversation (PR #14 §4.2); recorded as the new part's occupancy
   * base instead of the handoff-pack estimate when the worker could
   * read the fresh context.
   */
  tokensAfter?: number | null | undefined;
}

/** Backfill of the current part's start anchor (PR #14 §4.5). */
export interface RecordPartStartEntryInput {
  startEntry: string;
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
  "archive_delegation",
] as const;

export type DelegationToolName = (typeof DELEGATION_TOOL_NAMES)[number];

/** `delegate_to_agent` input. `workspaceId` defaults to the Bot's bound workspace. */
export interface DelegateToAgentInput {
  workspaceId?: string | null | undefined;
  role: DelegationRole;
  brief: string;
  /** Optional short human-readable name for the sub-agent (PR #19). */
  name?: string | null | undefined;
  /** Explicit model; else the workspace role default, else the Bot's main model. */
  model?: string | null | undefined;
}

/** `check_delegation` input: one `execId`, or a recent list when omitted. */
export interface CheckDelegationInput {
  execId?: string | null | undefined;
  limit?: number | null | undefined;
  /** List mode only: include archived delegations (default false). Ignored with `execId`. */
  includeArchived?: boolean | undefined;
}

/** `cancel_delegation` input. */
export interface CancelDelegationInput {
  execId: string;
}

/** `archive_delegation` input (PR #19): archive one finished delegation. */
export interface ArchiveDelegationInput {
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
  /** PR #19: optional human-readable sub-agent name; null when unnamed. */
  name: string | null;
  /** PR #18 §5: resolved model label (optional; never required by the tool schema). */
  model?: string | null | undefined;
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
  /** PR #19: epoch-ms when archived; null while unarchived. */
  archivedAt: number | null;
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

/** Worker-reported context occupancy (PR-13): Durable-usage-based estimate + model window. */
export interface ReportContextUsageInput {
  contextTokens?: number | null | undefined;
  windowTokens?: number | null | undefined;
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
  /** `archive_delegation` (PR #19): archive one finished delegation of the calling Bot. */
  archiveDelegation(sessionId: string, input: ArchiveDelegationInput): Promise<DelegationResult>;
  /** `update_bot_profile`: name/profile only, scoped by the calling Bot's session. */
  updateBotProfile(sessionId: string, input: BotProfileInput): Promise<BotProfileView>;
  /**
   * PR-12 event capture: append this Bot session's real messages /
   * tool calls / tool results to `events.sqlite` (secret-redacted,
   * dedupe-key idempotent). Fire-and-forget from the worker's hooks;
   * failures must never break a request, so the worker swallows.
   */
  captureEvents(sessionId: string, input: CaptureBotEventsInput): Promise<CaptureBotEventsResult>;
  /**
   * PR-13: persist the worker's latest context-occupancy estimate so
   * the header/UI can show real percent + token usage. Fire-and-forget
   * from the worker's hooks; failures must never break a request.
   */
  reportContextUsage(sessionId: string, input: ReportContextUsageInput): Promise<BotSessionRecord>;
  /**
   * PR-13: deterministic tool-layer prohibition check. The server
   * re-reads the three convention layers from disk on every call and
   * appends a redacted audit event when a call is blocked.
   */
  checkToolProhibition(
    sessionId: string,
    input: ToolProhibitionInvocation,
  ): Promise<ProhibitionVerdict>;
  /**
   * PR #14 §4.5: backfill the current part's `start_entry` when the
   * worker first reads durable entries (part 1 especially — its
   * anchor does not exist at session creation). First write wins
   * server-side. Optional in this structural interface so older
   * in-process fakes stay valid; the real client/server always carry
   * it and the worker treats absence as "no backfill".
   */
  recordPartStartEntry?(sessionId: string, input: RecordPartStartEntryInput): Promise<BotSessionRecord>;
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
 * A statically imported peer module namespace when it is the REAL
 * `@earendil-works/pi-roam` module, else `null`. Static imports are
 * what Pi Roam 1.11.0's `buildFacet` requires — host packages stay
 * external and are answered synchronously at facet evaluation, and a
 * facet declares synchronously (no top-level await, no dynamic
 * import). Standalone tests (peer not installed) resolve the same
 * specifiers to a marked stub (see `test-support/peer-stub/`), and
 * the marker makes this return `null` so the structural fallbacks
 * below apply exactly as when the peer is absent.
 */
export function realPeerModule(namespace: unknown): Record<string, unknown> | null {
  if (namespace === null || typeof namespace !== "object") return null;
  if ((namespace as { __peerStub?: unknown }).__peerStub === true) return null;
  return namespace as Record<string, unknown>;
}

/**
 * The optional `@earendil-works/pi-roam` peer surface used to declare
 * contracts through the REAL chord APIs at module evaluation time, so
 * declarations resolve synchronously before any facet `setup` runs
 * when the peer is installed in the host. The peer is never a runtime
 * dependency: in production it is the host's own module, and
 * standalone headless tests (peer absent, stub marker present) fall
 * back to the marked structural contract shapes declared below.
 */
export interface PiRoamPeerModules {
  plugin(name: string): {
    remote(name: string, declaration: Record<string, unknown>): unknown;
    local(name: string, declaration: Record<string, unknown>): unknown;
    registry(name: string, declaration: Record<string, unknown>): unknown;
    id(short: string): string;
    /** The plugin's catalog (`Messages`: `message(key)` + `translations`), present in Pi Roam 1.10.0 and 1.11.0. */
    messages?(catalogs: unknown): {
      message: (key: string) => unknown;
      translations: unknown;
      namespace?: string | undefined;
    };
  };
  Server(): unknown;
  /** The peer's background chord context; real remote calls reject a plain `{}`. */
  BACKGROUND_CONTEXT?: unknown;
  method(...args: any[]): unknown;
  obj(properties: Record<string, unknown>): unknown;
  str(): unknown;
  opt(schema: unknown): unknown;
  unknown(): unknown;
  /** The peer's boolean schema builder (present in 1.10.0 and 1.11.0). */
  bool?: (() => unknown) | undefined;
}

function loadPiRoamPeer(): PiRoamPeerModules | null {
  const loaded = realPeerModule(piRoamV1);
  if (loaded === null) return null;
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
}

/** The peer modules when `@earendil-works/pi-roam` is installed; `null` headlessly. */
export const piRoamPeer: PiRoamPeerModules | null = loadPiRoamPeer();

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
  "archiveDelegation",
  "updateBotProfile",
  "captureEvents",
  "reportContextUsage",
  "checkToolProhibition",
  "recordPartStartEntry",
] as const;

export type WorkbenchBridgeMethodName = (typeof WORKBENCH_BRIDGE_METHODS)[number];

/**
 * The remote bridge contract token. Declared through the real peer
 * when present:
 * `plugin("lihui.workbench").remote("bridge", { version: 1, params: { session }, hostAddress: () => Server(), methods: { …all 19 } })`
 * — registered in chord's own contract registry, so real `setUp` /
 * `contractData` accept it. Headlessly (peer absent) a structurally
 * identical fallback is declared and marked in the local declared-set:
 * `hostAddress` is a function and all 19 methods are declared, so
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
  /** All 19 bridge methods, declared. */
  readonly methods: Readonly<Record<WorkbenchBridgeMethodName, unknown>>;
}

function declareBridgeContract(): WorkbenchBridgeContractShape {
  if (piRoamPeer) {
    // Member calls on the peer maker (never destructured/detached):
    // peer factories may be class methods with `#private` state.
    // EVERY method passes the 2nd return-schema argument: in Chord,
    // single-argument `method(input)` declares a VOID method whose
    // cross-process calls return null/undefined (QA Round 4 P1 —
    // this broke every worker→server return value on real IPC).
    const args = (): unknown =>
      piRoamPeer.obj({
        sessionId: piRoamPeer.str(),
        tool: piRoamPeer.opt(piRoamPeer.str()),
        input: piRoamPeer.opt(piRoamPeer.unknown()),
      });
    const methods = {
      resolveBot: piRoamPeer.method(args(), piRoamPeer.unknown()),
      botSession: piRoamPeer.method(args(), piRoamPeer.unknown()),
      renderContext: piRoamPeer.method(args(), piRoamPeer.unknown()),
      memoryTool: piRoamPeer.method(args(), piRoamPeer.unknown()),
      evaluateSteward: piRoamPeer.method(args(), piRoamPeer.unknown()),
      claimStewardOperation: piRoamPeer.method(args(), piRoamPeer.unknown()),
      markStewardOperationExecuted: piRoamPeer.method(args(), piRoamPeer.unknown()),
      releaseStewardOperation: piRoamPeer.method(args(), piRoamPeer.unknown()),
      completeCompaction: piRoamPeer.method(args(), piRoamPeer.unknown()),
      completeRollover: piRoamPeer.method(args(), piRoamPeer.unknown()),
      delegateToAgent: piRoamPeer.method(args(), piRoamPeer.unknown()),
      checkDelegation: piRoamPeer.method(args(), piRoamPeer.unknown()),
      cancelDelegation: piRoamPeer.method(args(), piRoamPeer.unknown()),
      archiveDelegation: piRoamPeer.method(args(), piRoamPeer.unknown()),
      updateBotProfile: piRoamPeer.method(args(), piRoamPeer.unknown()),
      captureEvents: piRoamPeer.method(args(), piRoamPeer.unknown()),
      reportContextUsage: piRoamPeer.method(args(), piRoamPeer.unknown()),
      checkToolProhibition: piRoamPeer.method(args(), piRoamPeer.unknown()),
      recordPartStartEntry: piRoamPeer.method(args(), piRoamPeer.unknown()),
    };
    return piRoamPeer.plugin("lihui.workbench").remote("bridge", {
      version: 1,
      params: { session: piRoamPeer.str() },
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
    archiveDelegation: (sessionId, input) => call("archiveDelegation", { sessionId, input }),
    updateBotProfile: (sessionId, input) => call("updateBotProfile", { sessionId, input }),
    captureEvents: (sessionId, input) => call("captureEvents", { sessionId, input }),
    reportContextUsage: (sessionId, input) =>
      call("reportContextUsage", { sessionId, input }),
    checkToolProhibition: (sessionId, input) =>
      call("checkToolProhibition", { sessionId, input }),
    recordPartStartEntry: (sessionId, input) =>
      call("recordPartStartEntry", { sessionId, input }),
  };
}

// ---------------------------------------------------------------------------
// Browser UI <-> server bridge (PR-6). The web facet talks to the server
// ONLY through this contract (`lihui.workbench.ui`, v1, singleton on the
// server host): sidebar snapshot, Bot session header, the conventions
// editor, the cognition panel, manual rollover requests, and the
// create-workspace/Bot command. It is deliberately a SEPARATE contract
// from `WorkbenchBridge`: the model-side worker bridge has no
// `saveConventions` (or any conventions write) at all, so an agent can
// never write `conventions.md` — only the user's browser UI, through
// this contract, may. Every method takes one args object; results are
// JSON values. `botId`-scoped reads/writes are for the trusted user UI
// (the same trust as editing the file by hand); `sessionId`-scoped
// methods reverse-resolve the owning Bot in the registry, exactly like
// the worker bridge.
// ---------------------------------------------------------------------------

/** One execution Agent session as the sidebar shows it. */
export interface WorkbenchExecView {
  execId: string;
  execSession: string | null;
  role: DelegationRole;
  status: DelegationStatus;
  delivered: boolean;
  createdAt: number;
  /**
   * PR #20: epoch-ms when the delegation reached a terminal state
   * (completion time); null while active. Archived task cards show
   * this (falling back to `createdAt`), never the archive time.
   * Optional so older fixtures/views without it stay valid.
   */
  endedAt?: number | null | undefined;
  /** PR #19: optional human-readable sub-agent name; null when unnamed. */
  name: string | null;
  /** PR #19: resolved model label (same source as `DelegationView.model`). */
  model: string | null;
  /** PR #19: epoch-ms when archived; null while unarchived. */
  archivedAt: number | null;
}

/** One Bot as the sidebar shows it: registry record, steward session, recent executions. */
export interface WorkbenchBotView {
  bot: BotRecord;
  session: BotSessionRecord | null;
  executions: WorkbenchExecView[];
}

/** One workspace group of the sidebar snapshot: the workspace plus its Bots. */
export interface WorkbenchWorkspaceGroup {
  workspace: WorkspaceRecord;
  bots: WorkbenchBotView[];
  /** The Workspace's active first-class Agent Sessions (never Bot sessions). */
  agentSessions: WorkspaceSessionRecord[];
}

/**
 * One row of a Workspace's unified session list (PR #10): either a
 * user-created first-class Agent Session (`kind: "agent"`, no source
 * Bot) or a Bot-delegated Worker Session (`kind: "worker"`, with its
 * source Bot and delegation status). `title` is always present: agent
 * sessions without a user title fall back to their record id here.
 */
export interface WorkspaceSessionListItem {
  recordId: string;
  kind: "agent" | "worker";
  workspaceId: string;
  sessionId: string | null;
  title: string;
  status: string;
  sourceBotId: string | null;
  sourceBotName: string | null;
  execId: string | null;
  role: DelegationRole | null;
  createdAt: number;
  handedOffToBotId: string | null;
}

/** The result of handing an Agent Session off to a Bot for follow-up. */
export interface HandOffAgentSessionResult {
  session: WorkspaceSessionRecord;
  botId: string;
  botName: string;
}

/** The full sidebar snapshot: every registered workspace with its Bots and executions. */
export interface WorkbenchSnapshot {
  workspaces: WorkbenchWorkspaceGroup[];
}

/** The Bot session header's data (PR-6 `SessionParts` header item). */
export interface BotHeaderView {
  botId: string;
  workspaceId: string;
  sessionId: string;
  part: number;
  epoch: number;
  /** Current context size in tokens, when the host can report it; else null. */
  contextTokens: number | null;
  /** Usable budget the percentage is computed against, when known. */
  usableTokens: number | null;
  /** 0-100 context utilisation, when both figures are known. */
  percent: number | null;
  /** A manual rollover is persisted and waiting for the worker's next boundary. */
  pendingRollover: boolean;
  /** Model context window the percentage is computed against, when known (PR-13). */
  windowTokens?: number | null | undefined;
  /** Compactions in the current part (PR-13 header overview). */
  compactions?: number | undefined;
  /** A compaction is persisted and waiting for the worker's next boundary (PR-13). */
  pendingCompaction?: boolean | undefined;
  /** Reason recorded on the most recently closed part, when any (PR-13). */
  lastRolloverReason?: string | null | undefined;
  /**
   * Effective session model as `provider/model` (PR #15): the Bot's
   * configured `mainModel` when set, else the bound session's
   * currently selected model (the composer picker choice via
   * `sessionModelInfo`); `null` only when neither source names one.
   * Optional so older headers/fixtures without it stay valid — the
   * Session panel falls back to `bot.mainModel`.
   */
  effectiveModel?: string | null | undefined;
}

/** The conventions editor's data for one Bot (user-authored verbatim text). */
export interface ConventionsView {
  botId: string;
  content: string;
}

/** The result of a UI conventions save: the verbatim text now stored, plus its audit event. */
export interface SaveConventionsResult extends ConventionsView {
  eventId: number;
}

/** All three convention layers for one Bot (user-authored verbatim texts). */
export interface LayeredConventionsView {
  botId: string;
  workspaceId: string;
  global: string;
  workspace: string;
  bot: string;
}

/** The result of a UI layer save: the layer's verbatim text now stored, plus its audit event. */
export interface SaveLayerConventionsResult {
  botId: string;
  workspaceId: string;
  layer: ConventionLayer;
  content: string;
  eventId: number;
}

/** One historical cognition version (newest first in the panel, at most 5). */
export interface CognitionHistoryView {
  name: string;
  content: string;
}

/** One episode as the timeline shows it (title/kind/time/range/summary). */
export interface EpisodeTimelineEntry {
  id: number;
  kind: string;
  title: string;
  summary: string;
  ts: string;
  startEventId: number;
  endEventId: number;
  /** Raw events inside the range, when the host counted them. */
  eventCount?: number | undefined;
}

/** The episode timeline (PR-12): episodes newest first. */
export interface EpisodeTimelineView {
  botId: string;
  episodes: EpisodeTimelineEntry[];
}

/** The raw events inside one episode (timeline expand view). */
export interface EpisodeEventsView {
  botId: string;
  episodeId: number;
  events: EventRecord[];
}

/**
 * Reflection status (PR-12): lifecycle state, last run, the persisted
 * cursor, what is still pending behind it, and the configured
 * reflection model. `status` is `idle` until the first pass records
 * otherwise.
 */
export interface ReflectionStatusView {
  botId: string;
  status: ReflectionStatus;
  reason: string;
  lastRunAt: string;
  lastEventId: number;
  lastEpisodeId: number;
  pendingEvents: number;
  pendingBookmarks: number;
  pendingEpisodes: number;
  /**
   * The EFFECTIVE reflection model (PR #14 §1.6): `reflectModel`,
   * else `mainModel`, else the bound session's currently selected
   * model (`provider/model`); null only when no source yields one.
   */
  reflectModel: string | null;
}

/** The cognition panel's data: current text, recent versions, pending checks. */
export interface CognitionPanelView {
  botId: string;
  current: string;
  history: CognitionHistoryView[];
  pendingChecks: PendingCheck[];
  /** PR-12: episode timeline and reflection status, when the server fills them. */
  episodes?: EpisodeTimelineEntry[] | undefined;
  reflectionStatus?: ReflectionStatusView | undefined;
}

/** The result of a manual cognition save (UI bridge only). */
export interface SaveCognitionResult {
  botId: string;
  content: string;
  eventId: number;
  panel: CognitionPanelView;
}

/** `resolvePendingCheck` input: approve (with layer/text) or dismiss one check. */
export interface ResolvePendingCheckInput {
  checkId: string;
  action: "approve" | "dismiss";
  /** Approval target layer for proposals; defaults to the suggested layer. */
  layer?: ConventionLayer | null | undefined;
  /** Optional user-tweaked convention wording for proposals. */
  text?: string | null | undefined;
}

/** The result of resolving one pending check (UI bridge only). */
export interface ResolvePendingCheckResult {
  botId: string;
  check: PendingCheck;
  /** True when an approval appended a line to a conventions layer. */
  appended: boolean;
  panel: CognitionPanelView;
}

/** The result of a one-click cognition rollback: the panel as it stands after. */
export interface CognitionRollbackResult {
  botId: string;
  /** The history version that was restored. */
  name: string;
  panel: CognitionPanelView;
}

/** Input of the "新建工作区 / 新建 Bot" command: register a workspace and its first Bot. */
export interface CreateWorkspaceBotInput {
  workspace: RegisterWorkspaceInput;
  bot: RegisterBotInput & { botId: string; name: string; workspaceId: string };
}

/** The typed browser-UI -> server bridge; implemented by `WorkbenchServer`. */
export interface WorkbenchUiBridge {
  workbenchSnapshot(): Promise<WorkbenchSnapshot>;
  botHeader(sessionId: string): Promise<BotHeaderView>;
  /** Persist `pending_rollover` for the Bot owning `sessionId`; the worker executes it at its next boundary. */
  requestBotRollover(sessionId: string, reason?: string | null | undefined): Promise<BotSessionRecord>;
  readConventions(botId: string): Promise<ConventionsView>;
  saveConventions(botId: string, content: string): Promise<SaveConventionsResult>;
  /** All three convention layers (global / bound workspace / this Bot), verbatim. */
  readLayeredConventions(botId: string): Promise<LayeredConventionsView>;
  /** Save one convention layer verbatim (user UI only; there is no model-side equivalent). */
  saveLayerConventions(
    botId: string,
    layer: ConventionLayer,
    content: string,
  ): Promise<SaveLayerConventionsResult>;
  /** UI profile edit: name and/or profile (registry `role`) only — never conventions. */
  updateBotProfile(botId: string, input: BotProfileInput): Promise<BotRecord>;
  cognitionPanel(botId: string): Promise<CognitionPanelView>;
  rollbackCognition(botId: string, historyName: string): Promise<CognitionRollbackResult>;
  /** PR-12: manually save `cognition.md` (archives the replaced version, newest 5 kept). */
  saveCognition(botId: string, content: string): Promise<SaveCognitionResult>;
  /**
   * PR-12: approve/dismiss one `pending_checks.json` entry. Approval
   * of a proposal appends the wording (with `[#e<id>]`) to the chosen
   * layer's `conventions.md` — the only proposal→conventions path,
   * reachable from the user UI only, never from a model tool.
   */
  resolvePendingCheck(botId: string, input: ResolvePendingCheckInput): Promise<ResolvePendingCheckResult>;
  /** PR-12: reverse-chronological episode timeline for the memory panel. */
  episodeTimeline(botId: string): Promise<EpisodeTimelineView>;
  /** PR-12: raw events inside one episode (timeline expand). */
  episodeEvents(botId: string, episodeId: string): Promise<EpisodeEventsView>;
  /** PR-12: current reflection status (state, cursor, pending counts, model). */
  reflectionStatus(botId: string): Promise<ReflectionStatusView>;
  /** PR-12: manual reflection trigger (“立即整理”): segment, then reflect now. */
  requestReflection(botId: string): Promise<ReflectionStatusView>;
  createWorkspaceBot(input: CreateWorkspaceBotInput): Promise<WorkbenchBotView>;
  /**
   * Create/bind the Bot's session on retry (a `sessionId === null` Bot
   * whose first creation failed): returns the refreshed Bot view, whose
   * `bot.sessionId` is the newly bound session.
   */
  ensureBotSession(botId: string): Promise<WorkbenchBotView>;
  /** PR #10: register a Workspace alone — fully usable with zero Bots. */
  createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord>;
  /**
   * PR #10: register a Bot bound to an existing Workspace, or create
   * the Workspace alongside it; rolls back on Bot-session failure.
   */
  createBot(input: CreateBotInput): Promise<WorkbenchBotView>;
  /** PR #10: create a first-class Agent Session in a Workspace's folder. */
  createWorkspaceAgentSession(
    input: CreateWorkspaceAgentSessionInput,
  ): Promise<WorkspaceSessionRecord>;
  /**
   * PR #10: a Workspace's sessions — always its user-created Agent
   * Sessions, plus (when `showBotSessions`) the Worker Sessions its
   * Bots delegated there, each badged with its source Bot.
   */
  listWorkspaceSessions(
    workspaceId: string,
    showBotSessions: boolean,
  ): Promise<WorkspaceSessionListItem[]>;
  /** PR #10: archive a first-class Agent Session. */
  archiveWorkspaceAgentSession(sessionRecordId: string): Promise<WorkspaceSessionRecord>;
  /**
   * PR #10: hand an independent Agent Session off to a Bot (the given
   * one, else the Workspace's first Bot) for follow-up: records the
   * handoff, audits it into the Bot's memory, and notifies the Bot
   * session when a session control is reachable.
   */
  handOffAgentSessionToBot(
    input: HandOffAgentSessionInput,
  ): Promise<HandOffAgentSessionResult>;
  /** PR #10: cancel one of a Bot's delegations from the UI (tasks panel). */
  cancelDelegation(botId: string, execId: string): Promise<DelegationView>;
  /** PR #19: archive one finished delegation from the UI (tasks panel). */
  archiveDelegation(botId: string, execId: string): Promise<DelegationView>;
}

/** The UI bridge contract's method names, in interface order. */
export const WORKBENCH_UI_METHODS = [
  "workbenchSnapshot",
  "botHeader",
  "requestBotRollover",
  "readConventions",
  "saveConventions",
  "cognitionPanel",
  "rollbackCognition",
  "createWorkspaceBot",
  "ensureBotSession",
  "createWorkspace",
  "createBot",
  "createWorkspaceAgentSession",
  "listWorkspaceSessions",
  "archiveWorkspaceAgentSession",
  "handOffAgentSessionToBot",
  "cancelDelegation",
  "archiveDelegation",
  "readLayeredConventions",
  "saveLayerConventions",
  "updateBotProfile",
  "saveCognition",
  "resolvePendingCheck",
  "episodeTimeline",
  "episodeEvents",
  "reflectionStatus",
  "requestReflection",
] as const;

export type WorkbenchUiMethodName = (typeof WORKBENCH_UI_METHODS)[number];

/**
 * The UI bridge contract token (`lihui.workbench.ui` v1, singleton on
 * the server host). Declared through the real peer when present —
 * `plugin("lihui.workbench").remote("ui", { version: 1, params: {},
 * hostAddress: () => Server(), methods: { …all 26 } })` — so real chord
 * `setUp`/`contractData` accept it; headlessly the marked structural
 * fallback below (function `hostAddress`, all 26 methods) is used.
 */
export interface WorkbenchUiContractShape {
  readonly kind: "remote";
  readonly name: "lihui.workbench.ui";
  readonly version: 1;
  readonly params: Record<string, never>;
  readonly hostAddress: (params: Record<string, never>) => unknown;
  /** All 26 UI methods, declared. */
  readonly methods: Readonly<Record<WorkbenchUiMethodName, unknown>>;
}

function declareUiContract(): WorkbenchUiContractShape {
  if (piRoamPeer) {
    // Member calls on the peer maker (never destructured/detached).
    // Every method passes the 2nd return-schema argument — single-
    // argument `method(input)` declares a VOID method in Chord and
    // breaks cross-process return values (QA Round 4 P1).
    // Every argument key any UI method sends must be admitted here, or
    // real chord rejects the call (`args/<key>: unknown field`):
    // workbenchSnapshot {}, botHeader {sessionId}, requestBotRollover
    // {sessionId, reason}, readConventions {botId}, saveConventions
    // {botId, content}, readLayeredConventions {botId},
    // saveLayerConventions {botId, layer, content},
    // updateBotProfile {botId, name, profile}, cognitionPanel {botId},
    // rollbackCognition {botId, historyName}, createWorkspaceBot {input},
    // ensureBotSession {botId}, createWorkspace {input},
    // createBot {input}, createWorkspaceAgentSession {input},
    // listWorkspaceSessions {workspaceId, showBotSessions},
    // archiveWorkspaceAgentSession {sessionRecordId},
    // handOffAgentSessionToBot {input}, cancelDelegation {botId, execId},
    // archiveDelegation {botId, execId},
    // saveCognition {botId, content}, resolvePendingCheck {botId, checkId,
    // action, layer, text}, episodeTimeline {botId}, episodeEvents
    // {botId, episodeId}, reflectionStatus {botId}, requestReflection {botId}.
    const args = (): unknown =>
      piRoamPeer.obj({
        botId: piRoamPeer.opt(piRoamPeer.str()),
        sessionId: piRoamPeer.opt(piRoamPeer.str()),
        reason: piRoamPeer.opt(piRoamPeer.str()),
        content: piRoamPeer.opt(piRoamPeer.str()),
        historyName: piRoamPeer.opt(piRoamPeer.str()),
        input: piRoamPeer.opt(piRoamPeer.unknown()),
        workspaceId: piRoamPeer.opt(piRoamPeer.str()),
        sessionRecordId: piRoamPeer.opt(piRoamPeer.str()),
        execId: piRoamPeer.opt(piRoamPeer.str()),
        layer: piRoamPeer.opt(piRoamPeer.str()),
        name: piRoamPeer.opt(piRoamPeer.str()),
        profile: piRoamPeer.opt(piRoamPeer.str()),
        checkId: piRoamPeer.opt(piRoamPeer.str()),
        action: piRoamPeer.opt(piRoamPeer.str()),
        text: piRoamPeer.opt(piRoamPeer.str()),
        episodeId: piRoamPeer.opt(piRoamPeer.str()),
        showBotSessions: piRoamPeer.opt(
          typeof piRoamPeer.bool === "function" ? piRoamPeer.bool() : piRoamPeer.unknown(),
        ),
      });
    const methods = {
      workbenchSnapshot: piRoamPeer.method(args(), piRoamPeer.unknown()),
      botHeader: piRoamPeer.method(args(), piRoamPeer.unknown()),
      requestBotRollover: piRoamPeer.method(args(), piRoamPeer.unknown()),
      readConventions: piRoamPeer.method(args(), piRoamPeer.unknown()),
      saveConventions: piRoamPeer.method(args(), piRoamPeer.unknown()),
      cognitionPanel: piRoamPeer.method(args(), piRoamPeer.unknown()),
      rollbackCognition: piRoamPeer.method(args(), piRoamPeer.unknown()),
      createWorkspaceBot: piRoamPeer.method(args(), piRoamPeer.unknown()),
      ensureBotSession: piRoamPeer.method(args(), piRoamPeer.unknown()),
      createWorkspace: piRoamPeer.method(args(), piRoamPeer.unknown()),
      createBot: piRoamPeer.method(args(), piRoamPeer.unknown()),
      createWorkspaceAgentSession: piRoamPeer.method(args(), piRoamPeer.unknown()),
      listWorkspaceSessions: piRoamPeer.method(args(), piRoamPeer.unknown()),
      archiveWorkspaceAgentSession: piRoamPeer.method(args(), piRoamPeer.unknown()),
      handOffAgentSessionToBot: piRoamPeer.method(args(), piRoamPeer.unknown()),
      cancelDelegation: piRoamPeer.method(args(), piRoamPeer.unknown()),
      archiveDelegation: piRoamPeer.method(args(), piRoamPeer.unknown()),
      readLayeredConventions: piRoamPeer.method(args(), piRoamPeer.unknown()),
      saveLayerConventions: piRoamPeer.method(args(), piRoamPeer.unknown()),
      updateBotProfile: piRoamPeer.method(args(), piRoamPeer.unknown()),
      saveCognition: piRoamPeer.method(args(), piRoamPeer.unknown()),
      resolvePendingCheck: piRoamPeer.method(args(), piRoamPeer.unknown()),
      episodeTimeline: piRoamPeer.method(args(), piRoamPeer.unknown()),
      episodeEvents: piRoamPeer.method(args(), piRoamPeer.unknown()),
      reflectionStatus: piRoamPeer.method(args(), piRoamPeer.unknown()),
      requestReflection: piRoamPeer.method(args(), piRoamPeer.unknown()),
    };
    return piRoamPeer.plugin("lihui.workbench").remote("ui", {
      version: 1,
      params: {},
      hostAddress: () => piRoamPeer.Server(),
      methods,
    }) as WorkbenchUiContractShape;
  }
  const methods = Object.fromEntries(
    WORKBENCH_UI_METHODS.map((name) => [name, { args: { botId: "string" }, result: "unknown" }]),
  ) as Record<WorkbenchUiMethodName, unknown>;
  return markDeclaredContract({
    kind: "remote",
    name: "lihui.workbench.ui",
    version: 1,
    params: {},
    hostAddress: () => ({ kind: "server", params: {}, key: "server" }),
    methods,
  });
}

export const WorkbenchUiContract: WorkbenchUiContractShape = declareUiContract();

/** One UI bridge call's wire args: method fields only (no session scoping beyond the named method). */
export type WorkbenchUiCallArgs = { [field: string]: unknown };

/** A contract reference's call shape for the UI bridge (see `createWorkbenchUiClient`). */
export type WorkbenchUiReference = Record<
  WorkbenchUiMethodName,
  (args: WorkbenchUiCallArgs, context: object) => Promise<unknown>
>;

/**
 * Build a `WorkbenchUiBridge` client over a contract reference: each
 * method becomes one remote call `reference.<method>(args, context())`.
 */
export function createWorkbenchUiClient(
  reference: WorkbenchUiReference,
  context: () => object,
): WorkbenchUiBridge {
  const call = async <T,>(method: WorkbenchUiMethodName, args: WorkbenchUiCallArgs): Promise<T> =>
    (await reference[method](args, context())) as T;
  return {
    workbenchSnapshot: () => call("workbenchSnapshot", {}),
    botHeader: (sessionId) => call("botHeader", { sessionId }),
    requestBotRollover: (sessionId, reason) => call("requestBotRollover", { sessionId, reason }),
    readConventions: (botId) => call("readConventions", { botId }),
    saveConventions: (botId, content) => call("saveConventions", { botId, content }),
    cognitionPanel: (botId) => call("cognitionPanel", { botId }),
    rollbackCognition: (botId, historyName) => call("rollbackCognition", { botId, historyName }),
    createWorkspaceBot: (input) => call("createWorkspaceBot", { input }),
    ensureBotSession: (botId) => call("ensureBotSession", { botId }),
    createWorkspace: (input) => call("createWorkspace", { input }),
    createBot: (input) => call("createBot", { input }),
    createWorkspaceAgentSession: (input) => call("createWorkspaceAgentSession", { input }),
    listWorkspaceSessions: (workspaceId, showBotSessions) =>
      call("listWorkspaceSessions", { workspaceId, showBotSessions }),
    archiveWorkspaceAgentSession: (sessionRecordId) =>
      call("archiveWorkspaceAgentSession", { sessionRecordId }),
    handOffAgentSessionToBot: (input) => call("handOffAgentSessionToBot", { input }),
    cancelDelegation: (botId, execId) => call("cancelDelegation", { botId, execId }),
    archiveDelegation: (botId, execId) => call("archiveDelegation", { botId, execId }),
    readLayeredConventions: (botId) => call("readLayeredConventions", { botId }),
    saveLayerConventions: (botId, layer, content) =>
      call("saveLayerConventions", { botId, layer, content }),
    updateBotProfile: (botId, input) => call("updateBotProfile", { botId, name: input.name ?? undefined, profile: input.profile ?? undefined }),
    saveCognition: (botId, content) => call("saveCognition", { botId, content }),
    resolvePendingCheck: (botId, input) =>
      call("resolvePendingCheck", {
        botId,
        checkId: input.checkId,
        action: input.action,
        layer: input.layer ?? undefined,
        text: input.text ?? undefined,
      }),
    episodeTimeline: (botId) => call("episodeTimeline", { botId }),
    episodeEvents: (botId, episodeId) => call("episodeEvents", { botId, episodeId }),
    reflectionStatus: (botId) => call("reflectionStatus", { botId }),
    requestReflection: (botId) => call("requestReflection", { botId }),
  };
}
