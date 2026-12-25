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
// steward persistence step crosses this typed bridge; the server scopes
// each call by the Bot's registry record (`botId` -> bound `workspaceId`),
// never by worker-supplied scope claims.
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

/** Completion of an in-place compaction the worker executed locally. */
export interface CompleteCompactionInput {
  decision: StewardDecision;
  /** Post-compaction context size; recorded as the steward recheck-gate base. */
  tokensAfter?: number | null | undefined;
}

/** Completion of a rollover the worker executed locally via `conversation.reset`. */
export interface CompleteRolloverInput {
  decision: StewardDecision;
}

/** The typed worker -> server bridge; implemented by `WorkbenchServer`. */
export interface WorkbenchBridge {
  renderContext(botId: string): Promise<RenderedBotContext>;
  memoryTool(botId: string, tool: MemoryToolName, input: MemoryToolInput): Promise<MemoryToolResult>;
  evaluateSteward(botId: string, input: StewardInput): Promise<StewardDecision>;
  completeCompaction(botId: string, input: CompleteCompactionInput): Promise<BotSessionRecord>;
  completeRollover(botId: string, input: CompleteRolloverInput): Promise<BotSessionRecord>;
}
