// The worker facet (one per Bot session): PR-4 memory injection, the
// five memory tools, and the Session Steward execution loop, wired
// through Pi Roam 1.11.0 / pi-durable conventions.
//
// Boundaries that matter here:
// - Registration is real: the facet contributes a durable extension via
//   `self.contribute(HarnessPlugins, [defineExtension(...)])` whose
//   hooks are `hook(GenerationTask, { beforeRequest, onRunEnd })` and
//   `hook(CompactionTask, { beforeCompact })`, with the memory tools as
//   extension tools. The durable conversation comes from
//   `SessionHarness`'s `OpenHarness.durable`.
// - Identity + the three convention layers ride Pi Roam's native
//   prompt section (`workbench-identity`): the host re-renders it
//   before every request and appends a patch only when the text
//   changed, so profile/convention saves apply on the next request.
//   `beforeRequest` appends the same text only when no host-rendered
//   section is present (headless/legacy hosts) and otherwise leaves
//   host system entries — section patches and tool declarations,
//   including MCP arrivals — byte-for-byte alone: it rewrites only
//   `messages` for this one request, never the offered tool list.
// - A worker never opens `events.sqlite` or `registry.sqlite`; every
//   read/write crosses the typed `WorkbenchBridge` to the server facet
//   (the sole writer), scoped by this worker's bound Pi Roam
//   `sessionId` (the server reverse-resolves Bot ownership from it).
//   `api.conversationId` is Durable's decimal conversation id — never a
//   sessionId; it only tells hooks which conversation fired, and only
//   the primary (root) conversation is acted on.
// - Hook return shapes are the durable ones: `beforeRequest` returns
//   `{ messages }` (this request only, never the transcript) and
//   `beforeCompact` returns `{ kind: "summary", summary }`. `onRunEnd`
//   is a non-blocking observer: it schedules steward work on the
//   per-Bot queue and returns immediately.
// - Compaction and rollover execute only here, on this session's own
//   durable conversation, after claiming the server-side operation and
//   (for compact) settling the task via `waitForTask`. The server
//   records intent (`pending_rollover`/`pending_compaction`) and
//   idempotent completion; it never resets a conversation itself.

import {
  buildCheckpointGuidance,
  buildHandoffPack,
  CONVENTION_REPASTE_CONTEXT_TOKENS,
  CONVENTION_REPASTE_TOOL_STEPS,
  estimateTokens,
  truncateConventionsForRepaste,
  STEWARD_OPERATION_LEASE_MS,
  type BotSessionRecord,
  type HandoffInput,
  type StewardDecision,
  type StewardInput,
} from "../../packages/memory-core/src/index.ts";
import { createHash, randomUUID } from "node:crypto";
import { workbenchPlugin } from "./plugin.ts";
import {
  BOT_PROFILE_TOOL_NAMES,
  createWorkbenchBridgeClient,
  DELEGATION_TOOL_NAMES,
  isChordContext,
  MEMORY_TOOL_NAMES,
  piRoamPeer,
  resolveBridgeContext,
  WorkbenchBridgeContract,
  type BotProfileToolName,
  type CapturedBotEventInput,
  type DelegationToolName,
  type MemoryToolInput,
  type MemoryToolName,
  type WorkbenchBridge,
  type WorkbenchBridgeReference,
} from "./contract.ts";
import {
  CompactionTask,
  defineExtension,
  defineFacet,
  defineTool,
  GenerationTask,
  HarnessPlugins,
  markDeclaredContract,
  SessionHarness,
  ToolTask,
  WorkerRuntime,
  hook,
  type BeforeCompactRequest,
  type BeforeCompactResult,
  type BeforeToolResult,
  type ToolHookCall,
  type ContentBlock,
  type Context,
  type DurableConversation,
  type Extension,
  type FacetHost,
  type Harness,
  type HookApi,
  type Message,
  type OpenHarness,
  type PartSelf,
  type PromptInput,
  type PromptSection,
  type RunEnd,
  type RunEndApi,
  type RunEndMetrics,
  type SettledTask,
  type SystemMessage,
  type ToolExecutionResult,
  type ToolRegistration,
} from "./host.ts";
import { messages } from "./messages.ts";

const TOOL_DESCRIPTIONS: Record<MemoryToolName, string> = {
  memory_search: messages.en.memorySearch,
  memory_read: messages.en.memoryRead,
  memory_episodes: messages.en.memoryEpisodes,
  memory_query: messages.en.memoryQuery,
  memory_bookmark: messages.en.memoryBookmark,
};

const DELEGATION_TOOL_DESCRIPTIONS: Record<DelegationToolName, string> = {
  delegate_to_agent: messages.en.delegateToAgent,
  check_delegation: messages.en.checkDelegation,
  cancel_delegation: messages.en.cancelDelegation,
  archive_delegation: messages.en.archiveDelegation,
};

const PROFILE_TOOL_DESCRIPTIONS: Record<BotProfileToolName, string> = {
  update_bot_profile: messages.en.updateBotProfile,
};

/**
 * Tool names the `beforeTool` gate never judges (PR-13): read-only by
 * construction, so enforcement could only ever allow them — skipping
 * the bridge round-trip per call keeps the gate cheap. Mirrors the
 * read-only set in memory-core's enforcement module.
 */
const READ_ONLY_TOOL_SKIP: ReadonlySet<string> = new Set([
  "read",
  "read_file",
  "cat",
  "ls",
  "glob",
  "find",
  "rg",
  "grep",
  "memory_search",
  "memory_read",
  "memory_episodes",
  "memory_query",
  "check_delegation",
]);

/** Section key carrying identity + conventions in the system prompt (tagged: `<workbench-identity>…`). */
export const BOT_IDENTITY_SECTION_KEY = "workbench-identity";

type ToolParameters = ToolRegistration["parameters"];

const scopeProperty = {
  type: "string",
  enum: ["global", "workspace", "bot"],
  description:
    "Restrict to one memory scope. Omit to search everything visible to this Bot (its bound workspace plus its own private memory).",
};

/**
 * Explicit parameter schemas for every Bot-facing tool: names, types,
 * required fields and descriptions, instead of an arbitrary object.
 * Objects stay open (no `additionalProperties: false`), matching the
 * host's own coding-tool schemas, so a harmless extra field a model
 * adds cannot fail the call.
 */
export const MEMORY_TOOL_PARAMETER_SCHEMAS: Record<MemoryToolName, ToolParameters> = {
  memory_search: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "Full-text query over events and episode summaries. Three or more characters use FTS; shorter queries fall back to substring match.",
      },
      scope: scopeProperty,
      kind: {
        type: "string",
        enum: ["event", "episode"],
        description: "Restrict hits to raw events or to episode summaries.",
      },
      limit: { type: "integer", description: "Maximum hits (default 10, max 50)." },
    },
    required: ["query"],
  },
  memory_read: {
    type: "object",
    properties: {
      event_id: {
        type: "integer",
        description: "Anchor event id; reads the window of events around it.",
      },
      session_id: {
        type: "string",
        description: "Session id; reads that session's most recent visible events (used when event_id is omitted).",
      },
      before: { type: "integer", description: "Events to include before the anchor (default 5, max 50)." },
      after: { type: "integer", description: "Events to include after the anchor (default 5, max 50)." },
    },
    required: [],
  },
  memory_episodes: {
    type: "object",
    properties: {
      scope: scopeProperty,
      workspaceId: { type: "string", description: "Only episodes of this workspace (must be the bound workspace to return rows)." },
      botId: { type: "string", description: "Only episodes of this Bot (must be this Bot to return rows)." },
      since: { type: "string", description: "ISO-8601 timestamp; only episodes at or after it." },
      limit: { type: "integer", description: "Maximum episodes, newest first (default 20, max 100)." },
    },
    required: [],
  },
  memory_query: {
    type: "object",
    properties: {
      sql: {
        type: "string",
        description:
          "One read-only SELECT (or WITH … SELECT) over the scoped `events` and `episodes` views. Max 50 rows returned.",
      },
    },
    required: ["sql"],
  },
  memory_bookmark: {
    type: "object",
    properties: {
      note: {
        type: "string",
        description:
          "The note to bookmark. Call only when the user explicitly says to remember it; this does not change conventions or cognition.",
      },
      event_id: { type: "integer", description: "Optional id of the event this bookmark refers to." },
    },
    required: ["note"],
  },
};

export const DELEGATION_TOOL_PARAMETER_SCHEMAS: Record<DelegationToolName, ToolParameters> = {
  delegate_to_agent: {
    type: "object",
    properties: {
      workspaceId: {
        type: "string",
        description: "Workspace to run the execution Agent in. Defaults to this Bot's bound workspace.",
      },
      role: {
        type: "string",
        enum: ["dev", "review", "research"],
        description: "Execution role: dev (implement), review (verify), research (investigate).",
      },
      brief: { type: "string", description: "The task brief handed to the execution Agent, verbatim." },
      name: { type: "string", description: 'Optional short human-readable name for this sub-agent, shown in the sidebar and Tasks panel, e.g. "月度预算开发" or "Budget code review". Max 80 characters.' },
      model: {
        type: "string",
        description: "Optional explicit model. Defaults to the workspace role model, else this Bot's main model.",
      },
    },
    required: ["role", "brief"],
  },
  check_delegation: {
    type: "object",
    properties: {
      execId: { type: "string", description: "Delegation id to check. Omit to list this Bot's recent delegations." },
      limit: { type: "integer", description: "How many recent delegations to list when execId is omitted (default 20, max 100)." },
      includeArchived: { type: "boolean", description: "When listing delegations (no execId), include archived ones. Default false." },
    },
    required: [],
  },
  cancel_delegation: {
    type: "object",
    properties: {
      execId: { type: "string", description: "Id of the in-flight delegation to cancel (stops its execution session)." },
    },
    required: ["execId"],
  },
  archive_delegation: {
    type: "object",
    properties: {
      execId: { type: "string", description: "Id of the finished delegation to archive (done/failed/stopped/cancelled). Its history stays readable afterwards." },
    },
    required: ["execId"],
  },
};

export const PROFILE_TOOL_PARAMETER_SCHEMAS: Record<BotProfileToolName, ToolParameters> = {
  update_bot_profile: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "New display name for this Bot. Omit to keep the current name.",
      },
      profile: {
        type: "string",
        description:
          "New profile text: who this Bot is and what it is responsible for. Omit to keep the current profile. Never changes conventions.",
      },
    },
    required: [],
  },
};

/**
 * `structuredOutputSchema` of every Bot-facing tool (PR #14 §2):
 * Pi Roam 1.11 treats a returned `structuredOutput` with NO declared
 * schema as invalid structured output and flags the (successful)
 * call `isError` — in code mode the script's call then throws the
 * result JSON. These plain JSON schemas (the shape pi-schema's
 * builders compile to, verified against the real
 * `@earendil-works/pi-roam@1.11.0` validator) match each tool's
 * actual success return exactly: property types and always-present
 * fields are required; objects stay OPEN (no
 * `additionalProperties: false`) so an additive field can never
 * false-reject a success. Error results omit `structuredOutput`,
 * which the schema contract explicitly allows.
 */
const schemaString = { type: "string" } as const;
const schemaInteger = { type: "integer" } as const;
const schemaBoolean = { type: "boolean" } as const;
const schemaStringOrNull = { anyOf: [schemaString, { type: "null" }] } as const;
const schemaIntegerOrNull = { anyOf: [schemaInteger, { type: "null" }] } as const;

const searchHitSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["event", "episode"] },
    id: schemaInteger,
    eventId: schemaIntegerOrNull,
    snippet: schemaString,
    scope: { type: "string", enum: ["global", "workspace", "bot"] },
  },
  required: ["kind", "id", "eventId", "snippet", "scope"],
} as const;

const eventRecordSchema = {
  type: "object",
  properties: {
    id: schemaInteger,
    ts: schemaString,
    scope: schemaString,
    workspace_id: schemaStringOrNull,
    bot_id: schemaStringOrNull,
    session_id: schemaStringOrNull,
    actor: schemaString,
    kind: schemaString,
    content: schemaString,
    meta_json: schemaString,
  },
  required: ["id", "ts", "scope", "workspace_id", "bot_id", "session_id", "actor", "kind", "content", "meta_json"],
} as const;

const episodeCardSchema = {
  type: "object",
  properties: {
    id: schemaInteger,
    title: schemaString,
    summary: schemaString,
    start_event_id: schemaInteger,
    end_event_id: schemaInteger,
    kind: schemaString,
    ts: schemaString,
  },
  required: ["id", "title", "summary", "start_event_id", "end_event_id", "kind", "ts"],
} as const;

const delegationViewSchema = {
  type: "object",
  properties: {
    execId: schemaString,
    botId: schemaString,
    botSession: schemaString,
    workspaceId: schemaString,
    execSession: schemaStringOrNull,
    role: { type: "string", enum: ["dev", "review", "research"] },
    // PR #19: optional sub-agent name + archive stamp (declared, never required).
    name: schemaStringOrNull,
    archivedAt: schemaIntegerOrNull,
    // PR #18 §5: optional resolved-model label (declared, never required).
    model: schemaStringOrNull,
    status: schemaString,
    briefEvent: schemaInteger,
    resultEvent: schemaIntegerOrNull,
    briefAnchor: schemaString,
    resultAnchor: schemaStringOrNull,
    requestId: schemaString,
    delivered: schemaBoolean,
    dispatchedPart: schemaInteger,
    createdAt: schemaInteger,
    endedAt: schemaIntegerOrNull,
    summary: schemaString,
    error: schemaStringOrNull,
  },
  required: [
    "execId",
    "botId",
    "botSession",
    "workspaceId",
    "execSession",
    "role",
    "status",
    "briefEvent",
    "resultEvent",
    "briefAnchor",
    "resultAnchor",
    "requestId",
    "delivered",
    "dispatchedPart",
    "createdAt",
    "endedAt",
    "summary",
    "error",
  ],
} as const;

/** Accurate `structuredOutput` schemas for all ten Bot-facing tools (PR #14 §2). */
export const MEMORY_TOOL_STRUCTURED_OUTPUT_SCHEMAS: Record<MemoryToolName, object> = {
  memory_search: { type: "array", items: searchHitSchema },
  memory_read: {
    type: "object",
    properties: { events: { type: "array", items: eventRecordSchema } },
    required: ["events"],
  },
  memory_episodes: { type: "array", items: episodeCardSchema },
  memory_query: {
    type: "object",
    properties: {
      columns: { type: "array", items: schemaString },
      rows: { type: "array", items: {} },
      truncated: schemaBoolean,
    },
    required: ["columns", "rows", "truncated"],
  },
  memory_bookmark: {
    type: "object",
    properties: { bookmarkEventId: schemaInteger },
    required: ["bookmarkEventId"],
  },
};

export const DELEGATION_TOOL_STRUCTURED_OUTPUT_SCHEMAS: Record<DelegationToolName, object> = {
  delegate_to_agent: delegationViewSchema,
  check_delegation: {
    type: "object",
    properties: {
      delegation: { anyOf: [delegationViewSchema, { type: "null" }] },
      delegations: { type: "array", items: delegationViewSchema },
    },
    required: ["delegation", "delegations"],
  },
  cancel_delegation: delegationViewSchema,
  archive_delegation: delegationViewSchema,
};

export const PROFILE_TOOL_STRUCTURED_OUTPUT_SCHEMAS: Record<BotProfileToolName, object> = {
  update_bot_profile: {
    type: "object",
    properties: {
      botId: schemaString,
      name: schemaString,
      profile: schemaString,
      workspaceId: schemaString,
    },
    required: ["botId", "name", "profile", "workspaceId"],
  },
};

/**
 * A tool ERROR result (PR #14 §2): readable reason text for the
 * model, `isError: true`, and NO `structuredOutput` — error results
 * may omit the structured value under the schema contract, so an
 * error can never violate the tool's `structuredOutputSchema`.
 */
function toolErrorResult(message: string): ToolExecutionResult {
  return {
    isError: true,
    output: [{ type: "text", text: message }],
  };
}

function toolBridgeErrorResult(toolName: string, error: unknown): ToolExecutionResult {
  const detail = error instanceof Error ? error.message : String(error);
  return toolErrorResult(`Tool ${toolName} failed: ${detail}`);
}

/**
 * Steward evaluation policy for `onRunEnd`: only a cleanly answered run
 * (no cut-short after-answer tasks) may trigger auto-compact/switch or
 * execute a pending rollover. Every `unanswered` end — `aborted`,
 * `reset`, `model_error` (failed), `faulted`, `orphaned`, and the rest —
 * skips evaluation here; pending intent is picked up only by the clean
 * idle boundary (`runIdleBoundary`) or the server sweep.
 */
export function runEndAllowsStewardEvaluation(end: RunEnd): boolean {
  return end.kind === "answered" && end.cut == null;
}

/**
 * Whether a request continues an in-progress tool loop (QA Round 1
 * P1-2): the last non-system message is a tool result, or an
 * assistant tool call whose results have not landed yet. Rollover /
 * compaction must NEVER execute from such a request — reset would
 * land mid-loop and drop the tool results from the active context.
 * A trailing user message is a brand-new turn (safe boundary); a
 * trailing assistant text message is a finished answer.
 */
export function requestContinuesToolLoop(messages: readonly Message[]): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message === undefined || message.role === "system") continue;
    if (message.role === "toolResult") return true;
    if (message.role === "assistant") {
      const content = Array.isArray(message.content) ? message.content : [];
      return content.some(
        (block) => (block as { type?: unknown }).type === "toolCall",
      );
    }
    return false; // user — a brand-new turn
  }
  return false;
}

/**
 * Best-available durable entry anchor for a message (PR-13 P2-5):
 * the host's entry id when it carries one, else its timestamp.
 * Recorded as `parts.start_entry` / `end_entry` on rollover.
 */
export function entryAnchorOf(message: Message | undefined): string | null {
  if (message === undefined) return null;
  const record = message as unknown as Record<string, unknown>;
  for (const key of ["entryId", "entry_id", "id"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  const timestamp = record.timestamp;
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? `ts:${timestamp}` : null;
}

/**
 * Whether a settled compaction task completed. Strictly `"completed"`:
 * every other terminal status (`"failed"`, `"aborted"`, `"faulted"`, …)
 * means no compaction landed and `epoch` must not advance. Also accepts
 * the graph-view spelling `{ status: "terminal", outcome: { status } }`.
 */
export function compactionSettledCompleted(settled: SettledTask | undefined | null): boolean {
  const state = settled?.state;
  if (!state) return false;
  if (state.status === "completed") return true;
  if (state.status === "terminal") return state.outcome?.status === "completed";
  return false;
}

export interface BotWorkerOptions {
  /**
   * The Bot's bound Pi Roam `sessionId`. Required: every bridge call is
   * scoped by it (the server reverse-resolves Bot ownership from it).
   * `api.conversationId` (Durable's decimal conversation id) is NEVER
   * used as a sessionId — it only identifies which conversation fired.
   */
  sessionId: string;
  /**
   * The primary (root) conversation's Durable id, when known upfront.
   * Otherwise resolved lazily via `harness.root(context)`. Hooks and
   * tools ignore non-primary (auxiliary/sub-) conversations.
   */
  primaryConversationId?: string | undefined;
  /** Lease owner for steward operations; defaults to a fresh token per worker instance. */
  ownerToken?: string | undefined;
  /** Steward-operation lease duration in ms; defaults server-side. */
  operationLeaseMs?: number | undefined;
  bridge: WorkbenchBridge;
  /**
   * The session's Durable harness, or a LAZY getter for it (QA
   * Round 5 P0): on cold start `SessionHarness` registry may not be
   * contributed yet when the worker object is created, so the
   * production facet passes `() => harnessReg.value?.durable` and
   * every method resolves the CURRENT harness at call time.
   */
  harness: Harness | (() => Harness | undefined);
  /** Host-supplied context-size estimate; absent results fall back to pending-only evaluation. */
  getContextTokens?:
    | ((api: RunEndApi, context: Context) => Promise<number | undefined> | number | undefined)
    | undefined;
  /** Host-known steward signals (active work, open items, post-compaction size, …). */
  stewardSignals?: (() => Partial<RunEndMetrics>) | undefined;
  /** Structured goal/decisions/open-items material for checkpoints and handoffs. */
  handoffInput?: (() => HandoffInput) | undefined;
  clock?: (() => number) | undefined;
  /** Ambient context token for idle-boundary calls made outside a hook. */
  context?: Context | undefined;
  /**
   * Supplier for a genuine Chord context when no hook context is
   * live (QA Round 2): the production facet passes the same
   * resolver the bridge client uses (hook context → explicit dep →
   * peer `BACKGROUND_CONTEXT`), so Durable calls made from timers
   * never see a bare `{}` that real Chord rejects.
   */
  contextSupplier?: (() => Context) | undefined;
  /**
   * Shared holder for the active hook/tool chord context: hooks and tool
   * executions record their `context` here so bridge remote calls forward
   * it (falling back to the peer's `BACKGROUND_CONTEXT` — real chord
   * rejects plain `{}` contexts). Wired by `setupWorkerFacet`.
   */
  bridgeContextHolder?: { current: unknown } | undefined;
  /**
   * Pending-steward poll interval in ms (QA Round 1 P1-1/P1-2): how
   * often an idle worker checks for persisted `pending_rollover` /
   * `pending_compaction` and executes it at a genuine turn boundary.
   * Defaults to 2000ms; `0` disables the timer (tests drive
   * `pollPendingRollover()` directly). The timer is unref'd.
   */
  pendingPollMs?: number | undefined;
  /**
   * Run one pending poll immediately at startup (QA Round 3 P1 #1):
   * a just-woken worker must not wait a full poll interval before
   * its first check — the server holds `SessionStart` only briefly,
   * and the interval tick alone races Pi Roam's idle teardown.
   * The production facet enables this; tests opt in explicitly.
   */
  pollOnStart?: boolean | undefined;
}

/** Default pending-steward poll interval for production workers. */
export const DEFAULT_PENDING_POLL_MS = 2000;

interface OperationState {
  operationId: string;
  action: "compact" | "switch";
  executed: boolean;
}

function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
    .join("");
}

// -- PR-12 event capture ----------------------------------------------------
// The worker extracts capturable events from the durable messages it
// already sees (`beforeRequest` requests and the run-end context
// view): real user messages, Bot replies, assistant tool calls, and
// tool results. System messages are never captured (they carry our
// own injected identity/conventions), and neither are our per-request
// injected snapshot/delta/re-paste user messages. Each draft carries
// a stable dedupe key (tool-call id, else session+role+time+content
// hash), so re-sending the visible history on every request — after
// streaming, reconnects, or a worker restart — writes each event
// exactly once server-side.

/** Hard cap per captured content, so one huge tool result cannot bloat the log. */
export const MAX_CAPTURE_CONTENT_CHARS = 16_000;

function captureHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function truncateCapture(text: string): { content: string; truncated: boolean } {
  if (text.length <= MAX_CAPTURE_CONTENT_CHARS) return { content: text, truncated: false };
  return {
    content: `${text.slice(0, MAX_CAPTURE_CONTENT_CHARS)}\n… [captured excerpt truncated]`,
    truncated: true,
  };
}

function captureIso(timestamp: number): string | undefined {
  return Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toISOString() : undefined;
}

function stringField(block: ContentBlock, key: string): string | undefined {
  const value = block[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Extract the capturable events from one durable message list for
 * `sessionId` (pure; the caller dedupes by key before sending).
 * Assistant text and each toolCall block become separate events;
 * toolResult messages keep their tool call id in meta.
 */
export function extractCapturableEvents(
  messages: readonly Message[],
  sessionId: string,
): CapturedBotEventInput[] {
  const out: CapturedBotEventInput[] = [];
  const push = (draft: CapturedBotEventInput): void => {
    if (draft.content.trim().length === 0) return;
    out.push(draft);
  };
  for (const message of messages) {
    if (message.role === "system") continue;
    const ts = captureIso(message.timestamp);
    if (message.role === "user") {
      const text = messageText(message);
      if (
        text.startsWith("<memory-snapshot") ||
        text.startsWith("<memory-delta>") ||
        text.startsWith("<conventions-repaste>") ||
        // PR #14 §4.4: a rollover handoff pack lands as a user message
        // in the new part — it is a system record (already captured
        // server-side as `actor=system, kind=rollover` at completion),
        // never user speech. Skipping it here keeps memory search from
        // treating handoff text as something the user said.
        text.startsWith("[Handoff · part")
      ) {
        continue;
      }
      const { content, truncated } = truncateCapture(text);
      push({
        actor: "user",
        kind: "message",
        content,
        ...(ts !== undefined ? { ts } : {}),
        dedupeKey: `msg:${sessionId}:user:${message.timestamp}:${captureHash(text)}`,
        ...(truncated ? { meta: { truncated: true } } : {}),
      });
      continue;
    }
    if (message.role === "assistant") {
      const blocks = Array.isArray(message.content) ? message.content : [];
      const textParts: string[] = [];
      for (const block of blocks) {
        if (block.type === "toolCall") {
          const toolName = stringField(block, "name") ?? "tool";
          const toolCallId = stringField(block, "id") ?? stringField(block, "toolCallId");
          const argsValue = block.arguments;
          const argsText =
            typeof argsValue === "string" ? argsValue : JSON.stringify(argsValue ?? "");
          const raw = `${toolName} ${argsText}`.trim();
          const { content, truncated } = truncateCapture(raw);
          push({
            actor: "bot",
            kind: "tool_call",
            content,
            ...(ts !== undefined ? { ts } : {}),
            dedupeKey:
              toolCallId !== undefined
                ? `toolcall:${sessionId}:${toolCallId}`
                : `toolcall:${sessionId}:${message.timestamp}:${captureHash(raw)}`,
            meta: {
              ...(toolCallId !== undefined ? { toolCallId } : {}),
              toolName,
              ...(truncated ? { truncated: true } : {}),
            },
          });
        } else if (typeof block.text === "string") {
          textParts.push(block.text);
        }
      }
      const text = textParts.join("");
      if (text.trim().length > 0) {
        const { content, truncated } = truncateCapture(text);
        push({
          actor: "bot",
          kind: "message",
          content,
          ...(ts !== undefined ? { ts } : {}),
          dedupeKey: `msg:${sessionId}:bot:${message.timestamp}:${captureHash(text)}`,
          ...(truncated ? { meta: { truncated: true } } : {}),
        });
      }
      continue;
    }
    // toolResult
    const text = messageText(message);
    const toolCallId = message.toolCallId;
    const { content, truncated } = truncateCapture(
      text.trim().length > 0 ? text : `(${message.toolName} result)`,
    );
    push({
      actor: "bot",
      kind: "tool_result",
      content,
      ...(ts !== undefined ? { ts } : {}),
      dedupeKey:
        typeof toolCallId === "string" && toolCallId.length > 0
          ? `toolresult:${sessionId}:${toolCallId}`
          : `toolresult:${sessionId}:${message.timestamp}:${captureHash(text)}`,
      meta: {
        ...(typeof toolCallId === "string" && toolCallId.length > 0 ? { toolCallId } : {}),
        toolName: message.toolName,
        isError: message.isError,
        ...(truncated ? { truncated: true } : {}),
      },
    });
  }
  return out;
}

/** Text used only to estimate context size: visible text plus tool-call names/arguments. */
function requestTextForEstimate(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((block) => {
      if ("text" in block && typeof block.text === "string") return block.text;
      if (block.type === "toolCall") {
        const name = typeof block.name === "string" ? block.name : "";
        const args = "arguments" in block ? JSON.stringify(block.arguments ?? "") : "";
        return `${name} ${args}`;
      }
      return "";
    })
    .join("\n");
}

/** Estimated token size of a whole request message list (same estimator memory-core uses). */
export function estimateRequestTokens(messages: readonly Message[]): number {
  return estimateTokens(messages.map(requestTextForEstimate).join("\n"));
}

/**
 * Real provider usage tokens of one assistant message, when the host
 * reported them (`totalTokens`, else input+output+cache parts).
 */
export function assistantUsageTokens(message: Message): number | null {
  if (message.role !== "assistant") return null;
  const usage = (message as { usage?: unknown }).usage;
  if (usage === null || typeof usage !== "object") return null;
  const fields = usage as Record<string, unknown>;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const total = num(fields.totalTokens) ?? num(fields.total_tokens);
  if (total !== undefined) return total;
  const parts = [num(fields.input), num(fields.output), num(fields.cacheRead), num(fields.cacheWrite)].filter(
    (value): value is number => value !== undefined,
  );
  return parts.length > 0 ? parts.reduce((sum, value) => sum + value, 0) : null;
}

/**
 * Current context size per Pi Roam Durable semantics (PR-13): the
 * latest assistant response's REAL usage tokens plus estimated tokens
 * for every message after it. With no reported usage anywhere, falls
 * back to estimating the whole visible request.
 */
export function estimateContextTokens(messages: readonly Message[]): number {
  let usageIndex = -1;
  let usageTokens = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message === undefined) continue;
    const tokens = assistantUsageTokens(message);
    if (tokens !== null) {
      usageIndex = i;
      usageTokens = tokens;
      break;
    }
  }
  if (usageIndex < 0) return estimateRequestTokens(messages);
  const rest = messages
    .slice(usageIndex + 1)
    .map(requestTextForEstimate)
    .join("\n");
  return usageTokens + estimateTokens(rest);
}

/**
 * Consecutive tool steps in the current turn: assistant tool-call
 * messages after the latest user message (a continuation with no user
 * message counts from the start of the visible tail).
 */
export function countTrailingToolSteps(messages: readonly Message[]): number {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      start = i + 1;
      break;
    }
  }
  let steps = 0;
  for (let i = start; i < messages.length; i += 1) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const content = (message as { content?: unknown }).content;
    if (Array.isArray(content) && content.some((block) => (block as { type?: unknown }).type === "toolCall")) {
      steps += 1;
    }
  }
  return steps;
}

/**
 * Long-context re-paste trigger: the three-layer conventions are
 * re-attached near the current step for THIS request only when the
 * context is already long or this turn already ran several tool steps.
 */
export function shouldRepasteConventions(messages: readonly Message[]): boolean {
  if (countTrailingToolSteps(messages) >= CONVENTION_REPASTE_TOOL_STEPS) return true;
  return estimateRequestTokens(messages) >= CONVENTION_REPASTE_CONTEXT_TOKENS;
}

/**
 * The re-paste block: three-layer convention originals (cut at a line
 * boundary past the cap, stated in the block — never summarized).
 */
export function buildConventionRepaste(conventionsBlock: string): string {
  const { text, truncated } = truncateConventionsForRepaste(conventionsBlock);
  const note = truncated
    ? "Conventions re-pasted verbatim below were truncated to fit; the full original text remains in the system prompt above."
    : "Conventions re-pasted verbatim below (full original text also in the system prompt above):";
  return `<conventions-repaste>\n${note}\n\n${text}</conventions-repaste>\n`;
}

/**
 * Whether the host already rendered our identity section into this
 * request: either a system entry carries the section value (pi-ai
 * patch shape) or the expanded system text contains the tagged block.
 * When present, `beforeRequest` must not append a second copy.
 */
function hostIdentitySectionPresent(messages: readonly Message[]): boolean {
  for (const message of messages) {
    if (message.role !== "system") continue;
    const sections = (message as SystemMessage).sections;
    if (sections && typeof sections[BOT_IDENTITY_SECTION_KEY] === "string") return true;
    if (messageText(message).includes(`<${BOT_IDENTITY_SECTION_KEY}>`)) return true;
  }
  return false;
}

export class BotWorker {
  readonly sessionId: string;
  private readonly bridge: WorkbenchBridge;
  private readonly harnessOption: Harness | (() => Harness | undefined);
  private readonly getContextTokens: BotWorkerOptions["getContextTokens"];
  private readonly stewardSignals: (() => Partial<RunEndMetrics>) | undefined;
  private readonly handoffInput: (() => HandoffInput) | undefined;
  private readonly clock: (() => number) | undefined;
  private readonly ambientContext: Context;
  private readonly bridgeContextHolder: { current: unknown } | undefined;
  private readonly ownerToken: string;
  private readonly operationLeaseMs: number | undefined;
  private readonly primaryConversationIdOption: string | undefined;
  private primaryConversationIdCache: string | undefined;
  private queue: Promise<void> = Promise.resolve();
  private readonly conversations = new Map<string, DurableConversation>();
  private readonly processedRunEnds = new Set<string>();
  private lastExecutedKey: string | null = null;
  private operationState: OperationState | null = null;
  private lastDecision: StewardDecision | null = null;
  /** Instructions of the steward-initiated compaction in flight, if any (MF6 scoping). */
  private stewardCompactionInstructions: string | null = null;
  /** Dedupe keys this worker already sent (server dedupes again, so a restart re-send is safe). */
  private readonly sentCaptureKeys = new Set<string>();
  /**
   * First-entry anchors already offered for part-start backfill
   * (PR #14 §4.5), keyed by anchor so each part backfills at most
   * once per worker instance (the server applies first-write-wins).
   */
  private readonly partStartBackfillAnchors = new Set<string>();
  /** True only while this worker executes its own steward `conversation.compact(...)`. */
  private stewardCompactionInFlight = false;
  /**
   * True while a turn (generation / tool loop) is believed in
   * progress (QA Round 1 P1-2): set on every `beforeRequest`, cleared
   * in `onRunEnd`'s `finally` for EVERY end kind — answered, aborted,
   * faulted — so a crashed/aborted turn can never wedge the session.
   * Pending steward work never executes while this is set.
   */
  private activeTurn = false;
  /**
   * True after an `onRunEnd` in THIS instance and until the next
   * request (QA Round 1 P1-2): distinguishes "run ended (aborted
   * mid-tool-loop)" from "fresh instance, context mid-tool-loop, run
   * may still be in flight elsewhere" — only the former may execute
   * pending steward work from a tool-result-trailing context.
   */
  private runEndedCleanly = false;
  private pendingPollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly contextSupplier: (() => Context) | undefined;
  /** Last surfaced worker/poll error (QA Round 2: never silent). */
  private lastPollError: string | null = null;

  constructor(options: BotWorkerOptions) {
    if (!options.bridge) throw new TypeError("bridge is required");
    if (!options.harness) throw new TypeError("harness is required");
    if (typeof options.sessionId !== "string" || options.sessionId.trim().length === 0) {
      throw new TypeError("sessionId must be a non-empty string");
    }
    this.sessionId = options.sessionId;
    this.bridge = options.bridge;
    this.harnessOption = options.harness;
    this.getContextTokens = options.getContextTokens;
    this.stewardSignals = options.stewardSignals;
    this.handoffInput = options.handoffInput;
    this.clock = options.clock;
    this.ambientContext = options.context ?? {};
    this.contextSupplier = options.contextSupplier;
    this.bridgeContextHolder = options.bridgeContextHolder;
    this.ownerToken = options.ownerToken ?? randomUUID();
    this.operationLeaseMs = options.operationLeaseMs;
    this.primaryConversationIdOption = options.primaryConversationId;
    const pollMs = options.pendingPollMs;
    if (pollMs !== undefined && (!Number.isFinite(pollMs) || pollMs < 0)) {
      throw new RangeError(`Invalid pendingPollMs: ${options.pendingPollMs}`);
    }
    // QA Round 5 P1 #2: NO timer starts in the constructor unless the
    // caller explicitly opted in with `pendingPollMs`. The production
    // facet constructs workers during Chord's staging pass
    // (`recordFactory`), where a constructor timer would leak forever
    // holding INERT proxies; it starts polling only inside `onLive`.
    if (pollMs !== undefined && pollMs > 0) {
      this.startPendingPoll(pollMs);
    }
    if (options.pollOnStart === true) {
      // QA Round 3 P1 #1: check pending work NOW, not at the first
      // interval tick after startup.
      queueMicrotask(() => {
        void this.pollPendingRollover().catch(() => undefined);
      });
    }
  }

  /**
   * The CURRENT Durable harness (QA Round 5 P0): resolved at call
   * time from the lazy getter when the facet supplied one, so a
   * cold-start worker created before `SessionHarness` was
   * contributed starts working the moment it appears.
   */
  private resolveHarness(): Harness | undefined {
    return typeof this.harnessOption === "function"
      ? this.harnessOption()
      : this.harnessOption;
  }

  /**
   * Start the pending-steward poll timer (QA Round 5 P1 #2:
   * idempotent; called by the facet only once live). Unref'd: never
   * keeps the process alive; lease claiming dedupes across workers.
   */
  startPendingPoll(intervalMs: number = DEFAULT_PENDING_POLL_MS): void {
    if (this.pendingPollTimer !== null) return;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(`Invalid pending poll interval: ${intervalMs}`);
    }
    this.pendingPollTimer = setInterval(() => {
      void this.pollPendingRollover().catch(() => undefined);
    }, intervalMs);
    this.pendingPollTimer.unref?.();
  }

  /** Stop the pending-steward poll timer (tests / facet teardown). */
  stopPendingPoll(): void {
    if (this.pendingPollTimer !== null) {
      clearInterval(this.pendingPollTimer);
      this.pendingPollTimer = null;
    }
  }

  /** Whether a turn is currently believed in progress (QA Round 1 P1-2). */
  get inActiveTurn(): boolean {
    return this.activeTurn;
  }

  /** Last surfaced poll/pickup error, or null after a clean poll (QA Round 2). */
  get pollError(): string | null {
    return this.lastPollError;
  }

  /**
   * Record a worker error LOUDLY (QA Round 2): real Chord rejects a
   * bare `{}` context, and a poll that silently swallows that every
   * 2s hides a permanently stuck rollover. Warns once per distinct
   * message (no timer spam); cleared by the next clean poll.
   */
  private noteWorkerError(where: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const text = `${where}: ${message}`;
    if (text !== this.lastPollError) {
      this.lastPollError = text;
      console.warn(`[lihui.workbench] ${text}`);
    }
  }

  /**
   * A genuine Chord `Context` for Durable calls made outside hooks
   * (QA Round 2 root cause): live hook context → explicit ambient
   * context → supplier → peer `BACKGROUND_CONTEXT`. A plain `{}`
   * is only ever returned standalone (no peer), never mistaken for
   * a real context when the peer is present.
   */
  private ambientChordContext(): Context {
    const held = this.bridgeContextHolder?.current;
    if (isChordContext(held)) return held as Context;
    if (isChordContext(this.ambientContext)) return this.ambientContext;
    const supplied = this.contextSupplier?.();
    if (isChordContext(supplied)) return supplied as Context;
    return resolveBridgeContext(supplied);
  }

  /** Resolves when every queued steward operation has settled. */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  /** Forward this hook/tool call's chord context to the bridge client supplier. */
  private noteBridgeContext(context: Context): void {
    if (this.bridgeContextHolder) this.bridgeContextHolder.current = context;
  }

  /**
   * PR #14 §4.5: backfill the current part's `start_entry` the first
   * time this worker can read durable entries — part 1's anchor
   * cannot exist when the server creates the session, so it is
   * recorded here from the first visible message. Best-effort and
   * once per anchor per instance; the server applies
   * first-write-wins, so a rollover-recorded anchor always stands.
   * A bridge without the method (older fakes) simply skips.
   */
  private async backfillPartStartEntry(messages: readonly Message[]): Promise<void> {
    if (messages.length === 0) return;
    const record = (this.bridge as Partial<WorkbenchBridge>).recordPartStartEntry;
    if (typeof record !== "function") return;
    const anchor = entryAnchorOf(messages[0]);
    if (anchor === null || this.partStartBackfillAnchors.has(anchor)) return;
    this.partStartBackfillAnchors.add(anchor);
    if (this.partStartBackfillAnchors.size > 64) this.partStartBackfillAnchors.clear();
    try {
      await record.call(this.bridge, this.sessionId, { startEntry: anchor });
    } catch {
      // Retried on the next capture (anchor un-marked below).
      this.partStartBackfillAnchors.delete(anchor);
    }
  }

  /**
   * Send not-yet-sent capturable events from `messages` to the
   * server (PR-12), in bounded batches. Never throws into the
   * caller: capture is best-effort — a failed batch stays unsent
   * and is retried on the next request, and a bridge without
   * `captureEvents` (older fakes) simply skips capture.
   */
  async captureMessages(messages: readonly Message[]): Promise<void> {
    await this.backfillPartStartEntry(messages);
    const capture = (this.bridge as Partial<WorkbenchBridge>).captureEvents;
    if (typeof capture !== "function") return;
    const drafts = extractCapturableEvents(messages, this.sessionId).filter(
      (draft) => draft.dedupeKey == null || !this.sentCaptureKeys.has(draft.dedupeKey),
    );
    if (drafts.length === 0) return;
    // Bound growth: the server dedupes by key anyway, so forgetting
    // old keys only risks a harmless re-send that dedupes server-side.
    if (this.sentCaptureKeys.size > 5000) this.sentCaptureKeys.clear();
    for (let i = 0; i < drafts.length; i += 200) {
      const chunk = drafts.slice(i, i + 200);
      await capture.call(this.bridge, this.sessionId, { events: chunk });
      for (const draft of chunk) {
        if (draft.dedupeKey != null) this.sentCaptureKeys.add(draft.dedupeKey);
      }
    }
  }

  /** The durable extension this worker contributes to `HarnessPlugins`. */
  extension(): Extension {
    return defineExtension({
      name: workbenchPlugin.id("bot-session"),
      hooks: [
        hook(GenerationTask, {
          beforeRequest: (request: { readonly messages: readonly Message[] }, api: HookApi, context: Context) =>
            this.beforeRequest(request, api, context),
          onRunEnd: (end: RunEnd, api: RunEndApi, context: Context) => this.onRunEnd(end, api, context),
        }),
        hook(CompactionTask, {
          beforeCompact: (compaction: BeforeCompactRequest, api: HookApi, context: Context) =>
            this.beforeCompact(compaction, api, context),
        }),
        // PR-13: deterministic prohibition enforcement gates EVERY
        // tool call in this session (host coding tools included)
        // before intent is recorded or anything executes.
        hook(ToolTask, {
          beforeTool: (call: ToolHookCall, api: HookApi, context: Context) =>
            this.beforeTool(call, api, context),
        }),
      ],
      sections: [this.identitySection()],
      tools: [...this.memoryTools(), ...this.delegationTools(), ...this.profileTools()],
    });
  }

  /**
   * Native prompt section carrying identity + the three convention
   * layers. The host renders sections before each request and appends
   * a patch only when the text changed, so a profile/convention save
   * lands on the next request. Genuine bridge failures PROPAGATE on
   * purpose: the host then keeps the shown section text and reports
   * the error, whereas returning `undefined` would make the host
   * delete the section. The one exception is a NON-Bot session (this
   * worker facet also loads in ordinary workspace/Coding sessions,
   * where it is not a registered Bot): the server’s
   * `Unknown bot session` refusal maps to `undefined` (render
   * nothing, throw nothing on every request), while every other
   * error still propagates. Non-primary conversations render nothing.
   */
  identitySection(): PromptSection {
    return {
      key: BOT_IDENTITY_SECTION_KEY,
      render: async (input: PromptInput, context: Context) => {
        this.noteBridgeContext(context);
        if (!(await this.isPrimaryConversation(input.conversationId, context))) return undefined;
        try {
          const rendered = await this.bridge.renderContext(this.sessionId);
          return rendered.staticPrefix;
        } catch (error) {
          if (error instanceof Error && /^Unknown bot session\b/.test(error.message)) return undefined;
          throw error;
        }
      },
    };
  }

  /**
   * The four read-only memory tools plus `memory_bookmark` as extension
   * tools. Execution crosses the server bridge scoped by the calling
   * session, so `memory_bookmark` appends via the sole writer.
   */
  memoryTools(): ToolRegistration[] {
    return MEMORY_TOOL_NAMES.map((name) =>
      defineTool({
        name,
        description: TOOL_DESCRIPTIONS[name],
        parameters: MEMORY_TOOL_PARAMETER_SCHEMAS[name],
        structuredOutputSchema: MEMORY_TOOL_STRUCTURED_OUTPUT_SCHEMAS[name],
        execute: async (args, api, context): Promise<ToolExecutionResult> => {
          this.noteBridgeContext(context);
          if (!(await this.isPrimaryConversation(api.conversationId, context))) {
            return toolErrorResult("Memory tools are available only in the Bot's primary conversation.");
          }
          try {
            const result = await this.bridge.memoryTool(
              this.sessionId,
              name,
              args as unknown as MemoryToolInput,
            );
            return {
              output: [{ type: "text", text: JSON.stringify(result) }],
              structuredOutput: result,
            };
          } catch (error) {
            return toolBridgeErrorResult(name, error);
          }
        },
      }),
    );
  }

  /**
   * The four Bot-to-agent delegation tools (PR-5, PR #19), primary-conversation
   * only like the memory tools. Execution crosses the server bridge
   * scoped by the calling session — the server reverse-resolves Bot
   * ownership from it, so a Bot can only ever act on its own delegations.
   */
  delegationTools(): ToolRegistration[] {
    return DELEGATION_TOOL_NAMES.map((name) =>
      defineTool({
        name,
        description: DELEGATION_TOOL_DESCRIPTIONS[name],
        parameters: DELEGATION_TOOL_PARAMETER_SCHEMAS[name],
        structuredOutputSchema: DELEGATION_TOOL_STRUCTURED_OUTPUT_SCHEMAS[name],
        execute: async (args, api, context): Promise<ToolExecutionResult> => {
          this.noteBridgeContext(context);
          if (!(await this.isPrimaryConversation(api.conversationId, context))) {
            return toolErrorResult("Delegation tools are available only in the Bot's primary conversation.");
          }
          // PR-13: deterministic prohibition enforcement runs before
          // the delegation is persisted or dispatched anywhere.
          if (name === "delegate_to_agent") {
            const blocked = await this.guardToolCall(name, args);
            if (blocked !== null) {
              return toolErrorResult(blocked);
            }
          }
          try {
            const result =
              name === "delegate_to_agent"
                ? await this.bridge.delegateToAgent(this.sessionId, {
                    workspaceId: (args.workspaceId as string | null | undefined) ?? undefined,
                    role: args.role as "dev" | "review" | "research",
                    brief: args.brief as string,
                    name: (args.name as string | null | undefined) ?? undefined,
                    model: (args.model as string | null | undefined) ?? undefined,
                  })
                : name === "check_delegation"
                  ? await this.bridge.checkDelegation(this.sessionId, {
                      execId: (args.execId as string | null | undefined) ?? undefined,
                      limit: (args.limit as number | null | undefined) ?? undefined,
                      includeArchived: (args.includeArchived as boolean | null | undefined) ?? undefined,
                    })
                  : name === "archive_delegation"
                    ? await this.bridge.archiveDelegation(this.sessionId, {
                        execId: args.execId as string,
                      })
                    : await this.bridge.cancelDelegation(this.sessionId, {
                        execId: args.execId as string,
                      });
            return {
              output: [{ type: "text", text: JSON.stringify(result) }],
              structuredOutput: result,
            };
          } catch (error) {
            return toolBridgeErrorResult(name, error);
          }
        },
      }),
    );
  }

  /**
   * The profile tool (`update_bot_profile`): the Bot may change only
   * its own name/profile when the user asks it to in conversation.
   * There is deliberately NO conventions-writing tool — conventions
   * are user-authored only. Execution crosses the server bridge
   * scoped by the calling session, like every other Bot tool.
   */
  profileTools(): ToolRegistration[] {
    return BOT_PROFILE_TOOL_NAMES.map((name) =>
      defineTool({
        name,
        description: PROFILE_TOOL_DESCRIPTIONS[name],
        parameters: PROFILE_TOOL_PARAMETER_SCHEMAS[name],
        structuredOutputSchema: PROFILE_TOOL_STRUCTURED_OUTPUT_SCHEMAS[name],
        execute: async (args, api, context): Promise<ToolExecutionResult> => {
          this.noteBridgeContext(context);
          if (!(await this.isPrimaryConversation(api.conversationId, context))) {
            return toolErrorResult("Profile tools are available only in the Bot's primary conversation.");
          }
          try {
            const result = await this.bridge.updateBotProfile(this.sessionId, {
              name: (args.name as string | null | undefined) ?? undefined,
              profile: (args.profile as string | null | undefined) ?? undefined,
            });
            return {
              output: [{ type: "text", text: JSON.stringify(result) }],
              structuredOutput: result,
            };
          } catch (error) {
            return toolBridgeErrorResult(name, error);
          }
        },
      }),
    );
  }

  /**
   * Inject memory into this one request: epoch snapshot right after
   * the leading system messages, delta tail and (when triggered) the
   * conventions re-paste before the latest user message — or after
   * trailing tool results, never between an assistant tool call and
   * its results. Identity + conventions normally arrive via the
   * native `workbench-identity` section (host-rendered in prepare);
   * they are appended here only when no host section is present.
   * Host system entries (section/tool patches) are otherwise passed
   * through untouched. Returns `undefined` (request unchanged) when
   * the bridge fails.
   */
  async beforeRequest(
    request: { readonly messages: readonly Message[] },
    api: HookApi,
    context: Context,
  ): Promise<{ messages: Message[] } | undefined> {
    this.noteBridgeContext(context);
    if (!(await this.isPrimaryConversation(api.conversationId, context))) return undefined;
    // PR-12 capture: persist this request's real messages/tool
    // events before injecting memory. Best-effort — a capture
    // failure must never break the request itself.
    try {
      await this.captureMessages(request.messages);
    } catch {
      // Retried on the next request (nothing was marked sent).
    }
    let rendered;
    try {
      rendered = await this.bridge.renderContext(this.sessionId);
    } catch {
      return undefined;
    }
    const timestamp = this.clock?.() ?? Date.now();
    const out: Message[] = request.messages.map((message) => ({ ...message }));

    // Identity + conventions: appended ONLY when the host did not
    // already render the native section into this request. When the
    // section is present, every host system entry (section values,
    // toolsAdded/toolsRemoved patches) passes through untouched.
    if (!hostIdentitySectionPresent(request.messages)) {
      let systemIndex = -1;
      for (let i = out.length - 1; i >= 0; i -= 1) {
        if (out[i]?.role === "system") {
          systemIndex = i;
          break;
        }
      }
      if (systemIndex >= 0) {
        const system = out[systemIndex] as SystemMessage;
        out[systemIndex] = Array.isArray(system.content)
          ? { ...system, content: [...system.content, { type: "text", text: rendered.staticPrefix }] }
          : {
              ...system,
              content:
                system.content.length > 0
                  ? `${system.content}\n\n${rendered.staticPrefix}`
                  : rendered.staticPrefix,
            };
      } else {
        out.unshift({ role: "system", content: rendered.staticPrefix, timestamp });
      }
    }

    // Snapshot goes after the leading run of system messages (host
    // patch entries included), so the fixed order holds: system
    // (identity, conventions), then cognition snapshot + capabilities.
    let snapshotIndex = 0;
    while (snapshotIndex < out.length && out[snapshotIndex]?.role === "system") {
      snapshotIndex += 1;
    }

    // Tail placement (delta + re-paste) is computed on the post-system
    // array, before the snapshot insert shifts indices: after trailing
    // tool results, else immediately before the latest user message —
    // never between an assistant tool call and its results.
    let tailIndex: number | null = null;
    if (out.length > 0) {
      const last = out[out.length - 1];
      if (last?.role === "toolResult") {
        tailIndex = out.length;
      } else {
        let lastUser = -1;
        for (let i = out.length - 1; i >= 0; i -= 1) {
          if (out[i]?.role === "user") {
            lastUser = i;
            break;
          }
        }
        tailIndex = lastUser >= 0 ? lastUser : out.length;
      }
    }

    const snapshot: Message = {
      role: "user",
      content: `<memory-snapshot epoch="${rendered.epoch}">\n${rendered.epochSnapshot}</memory-snapshot>`,
      timestamp,
    };
    out.splice(snapshotIndex, 0, snapshot);

    const tailMessages: Message[] = [];
    if (rendered.deltaTail.length > 0) {
      tailMessages.push({ role: "user", content: rendered.deltaTail, timestamp });
    }
    if (rendered.hasConventions && shouldRepasteConventions(request.messages)) {
      tailMessages.push({
        role: "user",
        content: buildConventionRepaste(rendered.conventionsBlock),
        timestamp,
      });
    }
    if (tailIndex !== null && tailMessages.length > 0) {
      const adjusted = tailIndex >= snapshotIndex ? tailIndex + 1 : tailIndex;
      out.splice(adjusted, 0, ...tailMessages);
    }
    // Turn tracking (QA Round 1 P1-2): every request belongs to a
    // run; a tool-result-trailing request CONTINUES a tool loop and
    // must never execute steward work (see noteContextAndPending).
    const continuesToolLoop = requestContinuesToolLoop(request.messages);
    this.activeTurn = true;
    this.runEndedCleanly = false;
    // PR-13/QA Round 2: report this request's context occupancy
    // (fire-and-forget), and pick up steward work recorded while
    // idle (a manual rollover, an idle-sweep decision) so it executes
    // at this boundary instead of waiting for a run-end that may not
    // come. The pickup is AWAITED at a brand-new user turn so the
    // reset cannot race the current request; failures are surfaced
    // via noteWorkerError, never silently swallowed, and never break
    // the request itself.
    await this.noteContextAndPending(request.messages, continuesToolLoop, api, context).catch(() => undefined);
    return { messages: out };
  }

  /**
   * Occupancy report + pending-steward pickup (see `beforeRequest`).
   * Pickup is refused inside a tool loop (`continuesToolLoop`):
   * queued work waits for `onRunEnd` or the next brand-new user turn
   * (QA Round 1 P1-2).
   */
  private async noteContextAndPending(
    messages: readonly Message[],
    continuesToolLoop: boolean,
    api?: HookApi | undefined,
    context?: Context | undefined,
  ): Promise<void> {
    const bridge = this.bridge as Partial<WorkbenchBridge>;
    if (typeof bridge.reportContextUsage === "function") {
      const tokens = estimateContextTokens(messages);
      // Fire-and-forget (never delays the request): the report carries
      // the selected model's REAL `contextWindow` when the hook's
      // agent/models can name it (PR #14 §4.2), so every occupancy
      // surface divides by the same real window the composer uses.
      void (async () => {
        const windowTokens = api !== undefined && context !== undefined
          ? await this.modelWindowFromHook(api, context)
          : undefined;
        await bridge.reportContextUsage!(this.sessionId, {
          contextTokens: tokens,
          ...(windowTokens !== undefined ? { windowTokens } : {}),
        });
      })().catch(() => undefined);
    }
    if (continuesToolLoop) return;
    if (typeof bridge.botSession !== "function") return;
    let session: BotSessionRecord;
    try {
      session = await bridge.botSession(this.sessionId);
    } catch {
      return; // non-Bot session or bridge hiccup: pickup is best-effort here
    }
    if (session.pending_rollover == null && session.pending_compaction == null) return;
    try {
      await this.runIdleBoundary();
    } catch (error) {
      this.noteWorkerError("beforeRequest pending pickup failed", error);
    }
  }

  /**
   * One pending-steward poll (QA Round 1 P1-1 idle wake): when no
   * turn is active and the durable context is not mid-tool-loop,
   * execute persisted pending rollover/compaction at this idle
   * boundary. Returns true when a boundary evaluation ran. All
   * bridge failures fold to `false` (the next poll retries); lease
   * claiming keeps concurrent pollers exactly-once.
   */
  async pollPendingRollover(): Promise<boolean> {
    try {
      if (this.activeTurn) return false;
      const bridge = this.bridge as Partial<WorkbenchBridge>;
      if (typeof bridge.botSession !== "function") return false;
      let session: BotSessionRecord;
      try {
        session = await bridge.botSession(this.sessionId);
      } catch (error) {
        // Non-Bot sessions poll forever by design: expected and quiet.
        // Anything else (a rejected real Chord context!) is surfaced.
        const message = error instanceof Error ? error.message : String(error);
        if (!/^Unknown bot session\b/.test(message)) {
          this.noteWorkerError("pending-rollover poll failed", error);
        }
        return false;
      }
      if (session.pending_rollover == null && session.pending_compaction == null) {
        this.lastPollError = null;
        return false;
      }
      // QA Round 5 P0: harness not contributed yet (cold start) —
      // return cleanly; the harness-arrival routine polls again.
      if (!this.resolveHarness()) return false;
      try {
        const chordContext = this.ambientChordContext();
        const conversation = await this.primaryConversation(chordContext);
        const view = await conversation.context?.(chordContext);
        if (view && requestContinuesToolLoop(view.messages) && !this.runEndedCleanly) {
          // Context mid-tool-loop with no run-end observed in this
          // instance: a run may still be in flight (e.g. this worker
          // instance just started). Refuse and treat as active; the
          // run's own beforeRequest/onRunEnd cycle will clear the way.
          this.activeTurn = true;
          return false;
        }
      } catch {
        // Context unreadable: the activeTurn flag already said idle.
      }
      await this.runIdleBoundary();
      this.lastPollError = null;
      return true;
    } catch (error) {
      // QA Round 2: surface, never silently swallow (a rejected bare
      // `{}` context here previously hid a permanently stuck rollover).
      this.noteWorkerError("pending-rollover poll failed", error);
      return false;
    }
  }

  /**
   * PR-13 deterministic prohibition guard for this worker's own
   * mutating tools (delegation). The server re-reads the convention
   * layers from disk per call and writes the audit event on a block;
   * `delegateToAgent` re-checks server-side regardless, so a bridge
   * failure here fails open to that second gate, never silently past
   * both. Returns the blocking message, or null when allowed.
   */
  /**
   * `beforeTool` gate (PR-13): judge the call against the CURRENT
   * three-layer conventions via the server and block it with the
   * matched convention verbatim when a hard prohibition hits.
   * Well-known read-only tools skip the round-trip (enforcement can
   * never block them). Non-Bot sessions resolve through the
   * server's execution-session fallback (the delegating Bot's
   * conventions) or fail open when no Bot claims the session.
   */
  async beforeTool(
    call: ToolHookCall,
    api: HookApi,
    context: Context,
  ): Promise<BeforeToolResult | undefined> {
    this.noteBridgeContext(context);
    const name = typeof call.name === "string" ? call.name : "";
    if (READ_ONLY_TOOL_SKIP.has(name)) return undefined;
    if (!(await this.isPrimaryConversation(api.conversationId, context))) return undefined;
    const args =
      call.arguments !== null && typeof call.arguments === "object" && !Array.isArray(call.arguments)
        ? (call.arguments as Record<string, unknown>)
        : {};
    const blocked = await this.guardToolCall(name, args);
    return blocked !== null ? { block: blocked } : undefined;
  }

  private async guardToolCall(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string | null> {
    const check = (this.bridge as Partial<WorkbenchBridge>).checkToolProhibition;
    if (typeof check !== "function") return null;
    try {
      const verdict = await check.call(this.bridge, this.sessionId, {
        toolName,
        args,
        ...(typeof args.brief === "string" ? { text: args.brief } : {}),
      });
      return verdict.blocked ? verdict.message : null;
    } catch {
      return null;
    }
  }

  /**
   * Structured checkpoint for a steward-initiated in-place compaction,
   * as a durable summary decision. Scoped to this Bot's steward
   * compactions only — returns `undefined` (Durable default compaction)
   * when the conversation is not this Bot's primary conversation, when
   * this worker's session is not a registered Bot, or when the
   * compaction carries caller-supplied instructions that are not the
   * steward's own (e.g. a manual `/compact` with custom instructions,
   * whose summary must not be overwritten).
   */
  async beforeCompact(
    _compaction: BeforeCompactRequest,
    api: HookApi,
    context: Context,
  ): Promise<BeforeCompactResult | undefined> {
    this.noteBridgeContext(context);
    if (!(await this.isPrimaryConversation(api.conversationId, context))) return undefined;
    try {
      await this.bridge.resolveBot(this.sessionId);
    } catch {
      return undefined;
    }
    // Only a steward compaction this worker itself initiated (flag set
    // while its `conversation.compact(...)` runs) gets our checkpoint.
    // A manual /compact — with or without caller instructions — falls
    // through to Durable's default compaction.
    if (!this.stewardCompactionInFlight) return undefined;
    return { kind: "summary", summary: this.checkpointText(this.stewardCompactionInstructions ?? undefined) };
  }

  /**
   * Non-blocking observer (the host never awaits it): schedule steward
   * evaluation on the per-Bot queue and return immediately. Cleanly
   * answered runs evaluate; every other end is skipped per
   * `runEndAllowsStewardEvaluation`.
   */
  onRunEnd(end: RunEnd, api: RunEndApi, context: Context): void {
    this.noteBridgeContext(context);
    // QA Round 1 P1-2: EVERY run end — answered, aborted, faulted —
    // clears the active-turn flag in `finally` INSIDE the queued
    // work, so queue settlement implies cleared and a crashed/aborted
    // turn can never wedge the session against future boundaries.
    void this.enqueue(async () => {
      try {
        await this.handleRunEnd(end, api, context);
      } finally {
        this.activeTurn = false;
        this.runEndedCleanly = true;
      }
    }).catch(() => undefined);
  }

  /**
   * Idle-boundary evaluation: the awaitable path behind `onRunEnd`, for
   * when the host wakes an idle session (including a persisted pending
   * rollover/compaction recovered after a restart). Serialized with
   * `onRunEnd` work on the same queue; never executes mid-turn.
   */
  async runIdleBoundary(
    metrics: Partial<RunEndMetrics> = {},
    options: { turnInProgress?: boolean | undefined } = {},
  ): Promise<StewardDecision | null> {
    return this.enqueue(async () => {
      const chordContext = this.ambientChordContext();
      const resolved = await this.resolveMetrics(
        { conversationId: this.sessionId, now: () => this.clock?.() ?? Date.now() },
        chordContext,
        metrics.contextTokens,
        metrics,
      );
      if (!resolved) return null;
      return this.evaluateAndExecute(resolved, chordContext, options.turnInProgress ?? false);
    });
  }

  /**
   * Execute a steward decision already obtained elsewhere (e.g. the
   * server idle sweep returned it): claim the operation, run it locally
   * once, then report idempotent completion. Serialized on the queue.
   */
  async executeDecision(
    decision: StewardDecision,
    options: { tokensAfterCompaction?: number | null | undefined } = {},
  ): Promise<BotSessionRecord | null> {
    return this.enqueue(() =>
      this.executeClaimed(decision, this.ambientChordContext(), options.tokensAfterCompaction ?? null),
    );
  }

  private async handleRunEnd(
    end: RunEnd,
    api: RunEndApi,
    context: Context,
  ): Promise<StewardDecision | null> {
    if (!runEndAllowsStewardEvaluation(end)) return null;
    if (!(await this.isPrimaryConversation(api.conversationId, context))) return null;
    if (this.processedRunEnds.has(end.taskId)) return null;
    this.processedRunEnds.add(end.taskId);
    // PR-12 capture of the just-finished turn (the final Bot reply
    // may never appear in a later request): read the durable
    // context view and send anything new, dedupe-key idempotent.
    try {
      const conversation = await this.primaryConversation(context);
      const view = await conversation.context?.(context);
      if (view) await this.captureMessages(view.messages);
    } catch {
      // Best-effort: the next request's capture covers the same events.
    }
    const metrics = await this.resolveMetrics(api, context);
    if (!metrics) return null;
    return this.evaluateAndExecute(metrics, context);
  }

  private async evaluateAndExecute(
    metrics: RunEndMetrics,
    context: Context,
    turnInProgress = false,
  ): Promise<StewardDecision> {
    const decision = await this.evaluate(metrics, turnInProgress);
    this.lastDecision = decision;
    if (decision.action === "none") return decision;
    const key = `${decision.action}:${metrics.contextTokens}`;
    if (this.lastExecutedKey === key) return decision;
    const executed = await this.executeClaimed(
      decision,
      context,
      metrics.tokensAfterCompaction ?? null,
    );
    if (executed) this.lastExecutedKey = key;
    return decision;
  }

  private async executeClaimed(
    decision: StewardDecision,
    context: Context,
    tokensAfterCompaction: number | null,
  ): Promise<BotSessionRecord | null> {
    this.lastDecision = decision;
    if (decision.action === "none") return null;
    // QA Round 5 P0: without a Durable harness yet (cold start), do
    // not claim anything — the operation stays pending for the poll
    // that runs once `SessionHarness` arrives. Bookkeeping-only
    // resumes (`executed`) need no harness and proceed.
    if (this.operationState?.executed !== true && !this.resolveHarness()) return null;
    const action = decision.action;
    let state = this.operationState?.action === action ? this.operationState : null;
    const claimInput = {
      action,
      reason: decision.reason,
      ownerToken: this.ownerToken,
      leaseMs: this.operationLeaseMs ?? null,
    };
    if (!state) {
      const claim = await this.bridge.claimStewardOperation(this.sessionId, claimInput);
      if (!claim.granted) return null;
      // A restarted worker taking over an `executed` row (lease expired
      // after the previous worker died post-reset) resumes at bookkeeping.
      state = { operationId: claim.operationId, action, executed: claim.state === "executed" };
      this.operationState = state;
    } else {
      const claim = await this.bridge.claimStewardOperation(this.sessionId, {
        ...claimInput,
        operationId: state.operationId,
      });
      if (!claim.granted) {
        this.operationState = null;
        return null;
      }
      state.operationId = claim.operationId;
      if (claim.state === "executed") state.executed = true;
    }
    // Rollover entry anchors (PR-13 P2-5), captured around the reset
    // when the operation actually executes here; a resumed takeover
    // (already executed) has no fresh anchors to give.
    let rolloverEndEntry: string | null = null;
    let rolloverStartEntry: string | null = null;
    // Post-rollover context size measured from the fresh conversation
    // (PR #14 §4.2), when readable — the new part's occupancy base.
    let rolloverTokensAfter: number | null = null;
    if (!state.executed) {
      const conversation = await this.primaryConversation(context);
      if (action === "compact") {
        const instructions = this.checkpointText(
          decision.compaction?.instructions ?? decision.checkpointGuidance ?? undefined,
        );
        // Mark the steward compaction in flight: `beforeCompact` supplies
        // our checkpoint only while this flag is set (never for a manual
        // /compact, with or without custom instructions).
        this.stewardCompactionInstructions = instructions;
        this.stewardCompactionInFlight = true;
        let settled: SettledTask;
        let taskId: string;
        try {
          taskId = await conversation.compact(instructions, context);
          settled = await this.awaitCompactionTask(taskId, state, action, context);
        } finally {
          this.stewardCompactionInFlight = false;
        }
        if (!compactionSettledCompleted(settled)) {
          // No compaction landed: release the claim, never complete
          // (epoch must not advance, no checkpoint episode written).
          await this.bridge
            .releaseStewardOperation(this.sessionId, {
              operationId: state.operationId,
              reason: `compaction task settled ${settled?.state?.status ?? "unknown"}`,
            })
            .catch(() => {});
          this.operationState = null;
          throw new Error(
            `Compaction task ${taskId} did not complete (status: ${settled?.state?.status ?? "unknown"}); operation released without advancing epoch`,
          );
        }
      } else {
        const handoff =
          decision.handoff ??
          decision.handoffPack?.text ??
          buildHandoffPack(this.handoffInput?.() ?? {}).text;
        // Anchor the closed part's last entry before resetting, and
        // the new part's first entry (the handoff) right after.
        try {
          const before = await conversation.context?.(context);
          rolloverEndEntry = entryAnchorOf(before?.messages[before.messages.length - 1]);
        } catch {
          rolloverEndEntry = null;
        }
        await conversation.reset(handoff, context);
        try {
          const after = await conversation.context?.(context);
          rolloverStartEntry = entryAnchorOf(after?.messages[0]);
          if (after !== undefined) {
            rolloverTokensAfter = estimateContextTokens(after.messages);
          }
        } catch {
          rolloverStartEntry = null;
        }
      }
      // Persist executed BEFORE completion bookkeeping: if this worker
      // dies or completion fails, the next claim (same or restarted
      // worker, after lease expiry) resumes by completing only.
      await this.bridge.markStewardOperationExecuted(this.sessionId, {
        operationId: state.operationId,
      });
      state.executed = true;
    }
    const session =
      action === "compact"
        ? await this.bridge.completeCompaction(this.sessionId, {
            operationId: state.operationId,
            decision,
            tokensAfter: tokensAfterCompaction,
          })
        : await this.bridge.completeRollover(this.sessionId, {
            operationId: state.operationId,
            decision,
            ...(rolloverEndEntry !== null ? { endEntry: rolloverEndEntry } : {}),
            ...(rolloverStartEntry !== null ? { startEntry: rolloverStartEntry } : {}),
            ...(rolloverTokensAfter !== null ? { tokensAfter: rolloverTokensAfter } : {}),
          });
    this.operationState = null;
    return session;
  }

  /**
   * Settle a compaction task while renewing the operation lease, so a
   * long-running compaction (well past the claim lease) is never stolen
   * by another worker: resume-claiming our own operation periodically
   * extends `lease_expires_at` under the same owner token.
   */
  private async awaitCompactionTask(
    taskId: string,
    state: OperationState,
    action: "compact" | "switch",
    context: Context,
  ): Promise<SettledTask> {
    const leaseMs = this.operationLeaseMs ?? STEWARD_OPERATION_LEASE_MS;
    const renewEveryMs = Math.max(10, Math.floor(leaseMs / 3));
    const timer = setInterval(() => {
      void this.bridge
        .claimStewardOperation(this.sessionId, {
          action,
          operationId: state.operationId,
          ownerToken: this.ownerToken,
          leaseMs,
        })
        .catch(() => {});
    }, renewEveryMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      const harness = this.resolveHarness();
      if (!harness) throw new Error(`Durable harness unavailable for bot session: ${this.sessionId}`);
      return await harness.waitForTask(taskId, context);
    } finally {
      clearInterval(timer);
    }
  }

  private async evaluate(metrics: RunEndMetrics, turnInProgress = false): Promise<StewardDecision> {
    const handoff = this.handoffInput?.() ?? {};
    const input: StewardInput = {
      ...handoff,
      // Steward coordinates are server-persisted truth, not worker claims.
      part: undefined,
      epoch: undefined,
      contextTokens: metrics.contextTokens,
      usableTokens: metrics.usableTokens,
      windowTokens: metrics.windowTokens,
      reserveTokens: metrics.reserveTokens,
      // QA Round 1 P1-2: the TRUE turn state, never a hardcoded
      // false. Only `onRunEnd` and confirmed-idle boundaries pass
      // false; a mid-tool-loop evaluation defers via pending intent.
      turnInProgress,
      hasActiveWork: metrics.hasActiveWork,
      hasUnansweredQuestion: metrics.hasUnansweredQuestion,
      hasOpenItems: metrics.hasOpenItems,
      completed: metrics.completed,
      isStale: metrics.isStale,
      ...(metrics.rolloverTrigger !== undefined ? { rolloverTrigger: metrics.rolloverTrigger } : {}),
      now: metrics.now ?? this.clock?.(),
    };
    return this.bridge.evaluateSteward(this.sessionId, input);
  }

  /**
   * Resolve evaluation metrics: explicit/host-supplied usage wins;
   * otherwise estimate from the durable conversation's current context;
   * otherwise only persisted pending intent is actionable (its steward
   * branch fires regardless of token count). Never defaults to a
   * fabricated zero-token evaluation.
   */
  private async resolveMetrics(
    api: RunEndApi,
    context: Context,
    overrideTokens?: number,
    signalOverrides?: Partial<RunEndMetrics>,
  ): Promise<RunEndMetrics | undefined> {
    const signals: Partial<RunEndMetrics> = { ...this.stewardSignals?.() };
    // PR #14 §4.2: steward thresholds derive from the selected
    // model's real window whenever the hook can name it (explicit
    // signals/overrides still win below).
    if (signals.windowTokens == null) {
      const windowTokens = await this.modelWindowFromHook(api as HookApi, context);
      if (windowTokens !== undefined) signals.windowTokens = windowTokens;
    }
    for (const key of Object.keys(signalOverrides ?? {}) as Array<keyof RunEndMetrics>) {
      const value = signalOverrides?.[key];
      if (value !== undefined) {
        Object.assign(signals, { [key]: value });
      }
    }
    let tokens = overrideTokens;
    if (tokens == null) {
      try {
        tokens = (await this.getContextTokens?.(api, context)) ?? undefined;
      } catch {
        tokens = undefined;
      }
    }
    if (tokens == null) {
      tokens = await this.estimateFromConversation(context);
    }
    if (tokens == null || !Number.isFinite(tokens) || tokens < 0) {
      let pending = false;
      try {
        const session = await this.bridge.botSession(this.sessionId);
        pending = session.pending_rollover != null || session.pending_compaction != null;
      } catch {
        pending = false;
      }
      // Pending intent evaluates regardless of token count; with neither
      // usage nor pending intent there is nothing safe to decide.
      return pending ? { ...signals, contextTokens: 0 } : undefined;
    }
    return { ...signals, contextTokens: Math.floor(tokens) };
  }

  /**
   * The selected model's real `contextWindow` from a hook's
   * agent+models (PR #14 §4.2): `api.agent()` resolves the
   * conversation's `ModelRef` (`{ provider, modelId }`) and
   * `api.models.getModel(...)` answers the catalog model. Purely
   * best-effort — any missing piece yields `undefined` and callers
   * fall back (steward default only when the model declares none).
   */
  private async modelWindowFromHook(
    api: { models?: HookApi["models"]; agent?: HookApi["agent"] },
    context: Context,
  ): Promise<number | undefined> {
    try {
      if (typeof api.agent !== "function" || typeof api.models?.getModel !== "function") {
        return undefined;
      }
      const agent = await api.agent(context);
      const ref = agent?.model as { provider?: unknown; modelId?: unknown; model?: unknown } | undefined;
      const provider = typeof ref?.provider === "string" ? ref.provider : "";
      const modelId =
        typeof ref?.modelId === "string" ? ref.modelId : typeof ref?.model === "string" ? ref.model : "";
      if (provider.length === 0 || modelId.length === 0) return undefined;
      const model = api.models.getModel(provider, modelId);
      const window = model?.contextWindow;
      return typeof window === "number" && Number.isFinite(window) && window > 0
        ? Math.floor(window)
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async estimateFromConversation(context: Context): Promise<number | undefined> {
    try {
      const conversation = await this.primaryConversation(context);
      const view = await conversation.context?.(context);
      if (!view) return undefined;
      // PR-13: Durable semantics — last real usage + estimated tail.
      return estimateContextTokens(view.messages);
    } catch {
      return undefined;
    }
  }

  private checkpointText(instructions?: string): string {
    if (instructions && instructions.trim().length > 0) return instructions;
    const decision = this.lastDecision;
    if (decision?.compaction?.instructions) return decision.compaction.instructions;
    if (decision?.checkpointGuidance) return decision.checkpointGuidance;
    return buildCheckpointGuidance(this.handoffInput?.() ?? {});
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * The primary (root) conversation's Durable id: explicit option, else
   * cached, else `harness.root(context).id` (pi-durable reserves the
   * root conversation per session). `undefined` when the harness cannot
   * name it — hooks then cannot disprove primacy and act.
   */
  private async primaryConversationId(context: Context): Promise<string | undefined> {
    if (this.primaryConversationIdOption !== undefined) return this.primaryConversationIdOption;
    if (this.primaryConversationIdCache !== undefined) return this.primaryConversationIdCache;
    try {
      const root = await this.resolveHarness()?.root?.(context);
      if (root) {
        this.primaryConversationIdCache = root.id;
        this.conversations.set(root.id, root);
        return root.id;
      }
    } catch {
      // Fall through: unknown primary id.
    }
    return undefined;
  }

  private async isPrimaryConversation(conversationId: string, context: Context): Promise<boolean> {
    const primaryId = await this.primaryConversationId(context);
    return primaryId === undefined || primaryId === conversationId;
  }

  /** This Bot's primary durable conversation (for compact/reset/context reads). */
  private async primaryConversation(context: Context): Promise<DurableConversation> {
    const id = await this.primaryConversationId(context);
    if (id !== undefined) {
      const cached = this.conversations.get(id);
      if (cached) return cached;
      const conversation = await this.resolveHarness()?.conversation(id, context);
      if (conversation) {
        this.conversations.set(id, conversation);
        return conversation;
      }
    }
    const root = await this.resolveHarness()?.root?.(context).catch(() => undefined);
    if (root) {
      this.primaryConversationIdCache = root.id;
      this.conversations.set(root.id, root);
      return root;
    }
    throw new Error(`Unknown primary conversation for bot session: ${this.sessionId}`);
  }
}

/**
 * The host-lifetime local object this facet serves (real chord:
 * `contribute(host, name, register)` serves a `local(name, { version: 1,
 * params: {}, members: {} })` whose factory is the registration).
 * Its factory receives a `PartSelf` — the self that has `registry()`,
 * `get()` and `contribute()` — NOT the facet setup's `FacetSelf`,
 * which can only `contribute`.
 *
 * Declared through the real peer (`plugin("lihui.workbench").local(…)`)
 * when `@earendil-works/pi-roam` is installed — registered in chord's
 * own contract registry so real `setUp` accepts it — with a marked
 * structural fallback headlessly.
 */
function declareBotSessionObject(): unknown {
  if (piRoamPeer) {
    return piRoamPeer.plugin("lihui.workbench").local("bot-session-object", {
      version: 1,
      params: {},
      members: {},
    });
  }
  return markDeclaredContract(
    Object.freeze({
      kind: "local",
      name: workbenchPlugin.id("bot-session-object"),
      version: 1,
      params: {},
      members: {},
    }),
  );
}

export const BotSessionObject: unknown = declareBotSessionObject();

/** Injection points for `setupWorkerFacet` (headless tests bypass the registries/contract). */
export interface WorkerFacetDeps {
  /** An in-process bridge (tests); production builds a contract client instead. */
  bridge?: WorkbenchBridge;
  sessionId?: string;
  harness?: Harness;
  primaryConversationId?: string;
  /**
   * Chord-context supplier for contract calls made outside a hook/tool.
   * Hook/tool contexts are forwarded when valid; otherwise the peer's
   * `BACKGROUND_CONTEXT` is used (never a bare `{}` with the real peer).
   */
  context?: () => Context;
  /** Pending-poll interval the facet starts once live (default 2000ms; 0 disables). */
  pendingPollMs?: number | undefined;
}

/**
 * Synchronous facet wiring, exactly as real Pi Roam 1.11.0 / chord
 * exposes it: `setup` serves the host-lifetime local object via
 * `host.serve(...)`; the host runs its factory with a `PartSelf`.
 *
 * QA Round 5 lifecycle (cold start + staging):
 * - The factory keeps REACTIVE registry handles and reads `.value`
 *   lazily — on cold start `SessionHarness` may not be contributed
 *   yet, and the old one-shot read + `return {}` was terminal
 *   (Chord never retries a successfully-initialized object, so no
 *   worker ever existed). The worker is created and its extension
 *   contributed synchronously as soon as the session id is known,
 *   with a LAZY harness getter (`harnessReg.value?.durable`).
 * - Timers NEVER start in the constructor/factory: Chord's staging
 *   pass (`recordFactory`) would leak them holding INERT proxies.
 *   Polling starts only inside `self.onLive`, stops on ctx abort,
 *   and `self.on(harnessReg, …)` re-polls the moment `durable`
 *   arrives (only while live).
 * - Hosts without routines (legacy fakes): the factory itself is
 *   the live moment, so polling starts there as before.
 * Registry/contract tokens are shared by name+version, so the
 * local structural tokens ARE the real registries to a chord host.
 */
export function setupWorkerFacet(host: FacetHost, deps: WorkerFacetDeps = {}): void {
  host.serve(BotSessionObject, (_params: unknown, self: PartSelf) => {
    const harnessReg = deps.harness ? undefined : self.registry<OpenHarness>(SessionHarness);
    const runtimeReg = deps.sessionId
      ? undefined
      : self.registry<{ readonly session?: string }>(WorkerRuntime);
    const bridgeContextHolder: { current: unknown } = { current: undefined };
    // One resolver for bridge RPCs AND Durable calls made outside
    // hooks (QA Round 2): live hook context when there is one, else
    // the explicit dep, else the peer's genuine BACKGROUND_CONTEXT —
    // never a bare `{}` real Chord would reject.
    const chordContext = (): Context =>
      resolveBridgeContext(
        isChordContext(bridgeContextHolder.current)
          ? bridgeContextHolder.current
          : deps.context?.(),
      );
    const hasHarness = (): boolean => deps.harness !== undefined || harnessReg?.value?.durable !== undefined;
    const pollIntervalMs = deps.pendingPollMs ?? DEFAULT_PENDING_POLL_MS;
    let worker: BotWorker | undefined;
    let live = false;
    const activate = (created: BotWorker): void => {
      created.startPendingPoll(pollIntervalMs);
      if (hasHarness()) {
        void created.pollPendingRollover().catch(() => undefined);
      }
    };
    const ensureWorker = (): BotWorker | undefined => {
      if (worker) return worker;
      const sessionId = deps.sessionId ?? runtimeReg?.value?.session;
      if (!sessionId) return undefined;
      const bridge =
        deps.bridge ??
        createWorkbenchBridgeClient(
          self.get(WorkbenchBridgeContract, { session: sessionId }) as unknown as WorkbenchBridgeReference,
          chordContext,
        );
      worker = new BotWorker({
        sessionId,
        bridge,
        bridgeContextHolder,
        contextSupplier: chordContext,
        // Timers are started only once live (see onLive below); the
        // constructor itself must stay timer-free for staging.
        pendingPollMs: 0,
        harness: () => deps.harness ?? harnessReg?.value?.durable,
        ...(deps.primaryConversationId !== undefined ? { primaryConversationId: deps.primaryConversationId } : {}),
      });
      self.contribute(HarnessPlugins, [worker.extension()]);
      if (live) activate(worker);
      return worker;
    };
    // Harness arrival: poll the moment `durable` exists (only while live).
    if (typeof self.on === "function" && harnessReg !== undefined) {
      const harnessHandle: unknown = harnessReg;
      self.on(harnessHandle, async () => {
        if (!live) return;
        const created = ensureWorker();
        if (created) void created.pollPendingRollover().catch(() => undefined);
      });
    }
    if (typeof self.on === "function" && runtimeReg !== undefined) {
      const runtimeHandle: unknown = runtimeReg;
      self.on(runtimeHandle, async () => {
        ensureWorker();
      });
    }
    if (typeof self.onLive === "function") {
      self.onLive(async (ctx) => {
        live = true;
        const created = ensureWorker();
        if (created) activate(created);
        const signal = ctx.abortSignal;
        if (signal) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        live = false;
        created?.stopPendingPoll();
      });
    }
    const createdAtFactory = ensureWorker();
    if (createdAtFactory && typeof self.onLive !== "function") {
      // Legacy/fake hosts without routines: the factory run is live.
      live = true;
      activate(createdAtFactory);
    }
    return {};
  });
}

export default defineFacet((host, _self) => {
  setupWorkerFacet(host);
});
