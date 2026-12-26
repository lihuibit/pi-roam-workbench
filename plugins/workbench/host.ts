// Host-facing structural types, kept local so this plugin type-checks
// and tests standalone (no Pi Roam or React package required). Every
// shape mirrors Pi Roam 1.11.0 / `@earendil-works/pi-durable` 1.11.0
// verbatim where it matters: `defineFacet(setup)` answers `{ setup }`;
// a Bot session agent takes `setCompaction({ conversation, compaction })`;
// generation hooks return `{ messages }`, compaction hooks return
// `{ kind: "summary", summary } | { kind: "decline" }`, `onRunEnd` is a
// non-blocking observer over `RunEnd`, and `conversation.compact(...)`
// returns a `TaskId` settled via `harness.waitForTask(...)`. The small
// registry tokens at the bottom stand in for the chord `Registry`
// constants Pi Roam provides (`SessionHarness`, `HarnessPlugins`,
// `WorkerRuntime`) — shared by name+version, as in real chord — so
// headless tests drive the exact contract real wiring uses.

/**
 * What a facet's setup may serve on its host (Pi Roam `FacetHost` /
 * chord `FacetHost`, structural subset): `serve(contract, factory)`
 * serves a type (its factory gets the params — and, for remote types,
 * the principal/admitted value — plus the object's `PartSelf`), and
 * `serve(registry, provider)` serves a registry's composition.
 */
export interface FacetHost {
  serve(type: unknown, factory: (...args: any[]) => unknown, options?: unknown): void;
}

/**
 * What a facet's setup declares with besides the host (chord
 * `FacetSelf`, verbatim): ONLY `contribute`. There is deliberately no
 * `registry()` here — reading registries happens on a part/object's
 * own self (`PartSelf`) inside a served factory.
 */
export interface FacetSelf {
  contribute(token: unknown, value: unknown): void;
}

/**
 * A reference to a contract object (chord `Reference`, structural
 * subset): each method is called as `method(args, context)` and
 * resolves with the implementation's result, across processes when
 * the contract is remote.
 */
export type ContractReference = Record<string, (args: any, context: Context) => Promise<any>>;

/**
 * What a served object's factory declares with (chord `Self` /
 * `StoreSelf`, structural subset): `registry(token)` reads the
 * token's composed value as `{ value }` (read `.value` at use time),
 * `get(contract, params)` references another object (local or
 * remote, cross-process), `contribute(token, value)` publishes while
 * the object is live.
 */
export interface PartSelf {
  registry<T>(token: unknown): { readonly value: T | undefined };
  get(type: unknown, params: unknown): ContractReference;
  contribute(token: unknown, value: unknown): void;
  /**
   * Declare a routine over a native watchable (a registry handle):
   * `fn` gets the current value first, then one call per change.
   * Routines start only once the owner is live (never during
   * Chord's staging pass). Optional: absent on legacy/fake hosts.
   */
  on?(
    source: unknown,
    fn: (call: { readonly value: unknown }, ctx: Context) => void | Promise<void>,
  ): void;
  /**
   * Declare a routine called once the owner is live; returning ends
   * it, and the owner's end aborts its ctx (`ctx.abortSignal`).
   * Optional: absent on legacy/fake hosts.
   */
  onLive?(
    fn: (ctx: { readonly abortSignal?: AbortSignal | undefined }) => void | Promise<void>,
  ): void;
}

/** A facet: the setup Pi Roam runs once per host (server per Pi, worker per session, web per tab). */
export interface Facet {
  readonly setup: (host: FacetHost, self: FacetSelf) => void;
}

/** Defines a facet from its setup, by filename convention (`server.ts`/`worker.ts`/`web.tsx`). */
export function defineFacet(setup: Facet["setup"]): Facet {
  return { setup };
}

/**
 * Input for making one session workspace on the host — a Bot's
 * long-lived session or one delegation's execution session. Real
 * server code calls `makeWorkspace(things, SessionWorkspace, { workspace,
 * name, input: { model, location, shared }, by }, ctx)` and the
 * session's workspace id IS its session id; this adapter keeps the
 * plugin's structural spelling (`model` is the resolved model name,
 * or null for the session defaults).
 */
/**
 * A real Pi Roam model selection (PR #14 §1): the host's
 * `ModelChoice` object exactly as the sessions contract spells it
 * (`{ provider, model, thinking }`, Pi Roam 1.11.0
 * `ModelChoiceOrNull`). Passed through to `makeWorkspace` verbatim —
 * never coerced to a display-name string, which the host adapter's
 * `provider/model` parse would drop.
 */
export interface SessionModelChoice {
  readonly provider: string;
  readonly model: string;
  readonly thinking?: string | undefined;
}

export interface MakeWorkspaceInput {
  name: string;
  /**
   * The resolved model: a `provider/model` name, a host model-choice
   * object (the bound session's currently selected model), or null
   * for the session defaults.
   */
  model: string | SessionModelChoice | null;
  /** The target workspace's directory (the session's folder location). */
  location: string;
  /** A Bot/execution session is never shared with rows from above. */
  shared: false;
}

/** A conversation's key (real type is a branded string; structural subset). */
export type ConversationKey = string;

/** Per-conversation compaction settings (sessions contract, structural subset). */
export interface CompactionSettings {
  enabled?: boolean | undefined;
  reserveTokens?: number | undefined;
  keepRecentTokens?: number | undefined;
  backgroundTokens?: number | undefined;
}

/** Input to the session agent's `setCompaction` method (sessions contract, verbatim). */
export interface SetCompactionInput {
  conversation: ConversationKey;
  compaction: CompactionSettings | null;
}

/**
 * The session agent for one Pi Roam session. `setCompaction` is the only
 * supported way to disable automatic compaction for a Bot session: its
 * `{ enabled: false }` outranks upper-level settings, and the host
 * harness re-applies per-session settings on its own, so a direct write
 * to the durable conversation would be overwritten.
 */
export interface SessionAgent {
  setCompaction(input: SetCompactionInput): void | Promise<void>;
}

/**
 * Who sent a `SessionControl.send` input (real `ServerInput.author`,
 * sessions contract 1.11.0, verbatim kinds). The plugin's own inputs
 * use `{ kind: "plugin", plugin: "lihui.workbench", name }`; a retry
 * with the same author + `requestId` to the same conversation is
 * placed exactly once (the host scopes the key by author).
 */
export type SessionControlAuthor =
  | { kind: "person"; person: string; name: string }
  | { kind: "agent"; session: string; name: string }
  | {
      kind: "subagent";
      conversation: ConversationKey;
      name: string;
      outcome: "answered" | "failed" | "stopped";
    }
  | { kind: "conversation"; conversation: ConversationKey; name: string; main?: true | undefined }
  | { kind: "plugin"; plugin: string; name: string };

/** Input to `SessionControl.send` (real `ServerInput`, verbatim fields). */
export interface SessionControlSendInput {
  /** Target conversation key; the main conversation when left out. */
  conversation?: ConversationKey | undefined;
  /** Text after the sender block built from `author`. */
  text: string;
  author: SessionControlAuthor;
  entry?: { kind: string; data: unknown } | undefined;
  /** Caller-chosen idempotency key: a retried send with the same author+id is taken once. */
  requestId: string;
  whenBusy?: "followUp" | "steer" | undefined;
}

/** Input to `SessionControl.answer` (real contract: newest `entries` entries, 1 default, 100 max). */
export interface SessionControlAnswerInput {
  conversation?: ConversationKey | undefined;
  entries?: number | undefined;
}

/**
 * One final answer from `SessionControl.answer` (real `ControlAnswer`):
 * its words, its message time (epoch ms), and the author of the input
 * it followed (`null` when that input names none / none precedes it).
 * Matching a delegation's brief is therefore: author is this plugin's,
 * or (author unknown) the timestamp is not before dispatch.
 */
export interface SessionControlAnswerRecord {
  text: string;
  at: number;
  author: SessionControlAuthor | null;
}

/**
 * The run kind a session's summary/reporter names (real
 * `SessionSummary.run` / `RunState.kind`): `busy` while a run is set,
 * `failed`/`stopped` by the newest run's outcome, else `idle`.
 * `SessionControl.answer` itself reports only `idle`/`working`, so
 * this adapter surfaces the run kind (when the host can name it) for
 * the reconciler's failed-vs-stopped distinction.
 */
export type SessionControlRunState = "idle" | "busy" | "failed" | "stopped";

/** Result of `SessionControl.answer` (real `ControlAnswer` plus the run kind above). */
export interface SessionControlAnswerResult {
  state: "idle" | "working";
  answers: SessionControlAnswerRecord[];
  /**
   * Adapter enrichment: summary run kind (`busy` == `working`), or the
   * real `RunState` object (`{ kind: "failed", reason, detail? }`)
   * when the host passes the sessions contract through; absent when
   * the host only reports `state`.
   */
  run?: SessionControlRunState | string | { kind?: string | undefined; reason?: string | undefined } | undefined;
  /** Failure/stop reason code when the host reports one (never detail quoting a transcript). */
  reason?: string | undefined;
}

/** Input to `SessionControl.stop` (a person's Stop when a run is under way). */
export interface SessionControlStopInput {
  conversation?: ConversationKey | undefined;
}

/** Result of `SessionControl.stop`: `{ stopped: false }` when no run was under way. */
export interface SessionControlStopResult {
  stopped: boolean;
}

/**
 * Server code's control over ONE session (real `SessionControl`
 * contract `pi.sessions.control`, addressed by `{ session }`, served
 * on the session's worker for the server alone): `send` places an
 * input (`requestId` is the idempotency key), `answer` reads the
 * newest final answers without starting anything, `stop` stops a
 * running conversation. A host adapter binds the session id once, so
 * callers never repeat it per method.
 */
export interface SessionControl {
  send(input: SessionControlSendInput): Promise<null>;
  answer(input?: SessionControlAnswerInput | undefined): Promise<SessionControlAnswerResult>;
  stop(input?: SessionControlStopInput | undefined): Promise<SessionControlStopResult>;
}

/** The host adapter over Pi Roam's `makeWorkspace(SessionWorkspace, …)` and session agents. */
export interface SessionHost {
  makeWorkspace(input: MakeWorkspaceInput): Promise<{ sessionId: string }>;
  /**
   * Find an existing session by its exact workspace name, when the host
   * can list sessions. Delegation dispatch names every execution
   * session deterministically (`workbench-exec-<execId>`), so after a
   * crash between `makeWorkspace` succeeding and the session id being
   * persisted, recovery reuses the found session instead of creating
   * a duplicate orphan. `undefined` means "not found" (make a new one).
   */
  findSessionByName?(name: string): Promise<string | undefined> | string | undefined;
  /**
   * The `SessionControl` for a bound session (execution sessions and
   * Bot sessions alike). Optional so minimal hosts (and PR-3 fakes)
   * without session control still work; delegation dispatch,
   * reconciliation and summary delivery require it per session.
   */
  sessionControl?(sessionId: string): SessionControl | undefined;
  /**
   * The agent for a bound session. Optional so minimal hosts (and PR-3
   * fakes) without agent access still work; when present, the server
   * disables automatic compaction on creation and on startup recovery.
   */
  sessionAgent?(sessionId: string): SessionAgent | undefined;
  /**
   * The session's primary (root) conversation key, for `setCompaction`.
   * The sessions contract takes a `ConversationKey` — the primary
   * conversation's key as Durable spells it (decimal text) — never the
   * Pi Roam `sessionId`. Hosts resolve it here; when a host cannot,
   * the server skips `setCompaction` rather than casting `sessionId`.
   */
  primaryConversationKey?(sessionId: string): ConversationKey | undefined;
  /**
   * Start the session's worker host if it is stopped (QA Round 2/3):
   * the real adapter holds `SessionStart` (`root.get`) — the same
   * start pass Pi Roam itself uses — and, when `isComplete` is
   * given, keeps holding it (polling `isComplete`) until the work
   * completes or `timeoutMs` elapses, so Pi Roam cannot tear the
   * just-woken worker down mid-rollover. Optional: absent means
   * the host cannot wake sessions.
   */
  wakeSession?(
    sessionId: string,
    isComplete?: (() => Promise<boolean> | boolean) | undefined,
    options?: { timeoutMs?: number | undefined; pollMs?: number | undefined } | undefined,
  ): Promise<void> | void;
  /**
   * The model CURRENTLY selected for a session (PR #14 §1/§4.2): the
   * host's own selection for the session's main conversation (the
   * chat-input picker choice, via `ConversationChoice`), returned as
   * the raw choice object — never a display string — plus the
   * selected model's real `contextWindow` when the host's catalog can
   * name one. `undefined` means the host cannot tell; `choice: null`
   * means it can tell and none is selected.
   */
  sessionModelInfo?(
    sessionId: string,
  ): Promise<{ choice: SessionModelChoice | null; contextWindow?: number | null | undefined } | undefined>;
  /**
   * Archive (retire) a session the host made for this plugin — the
   * one-shot reflection/segment sessions (PR #14 §1.4): the parent
   * workspace's `archiveWorkspace({ workspace, archived: true })` in
   * real Pi Roam. Optional so minimal hosts still work; the server
   * always calls it (when present) for every one-shot session it made,
   * on success, failure, and timeout alike.
   */
  archiveSession?(sessionId: string): Promise<void> | void;
  /**
   * Liveness probe for hosts bound to one Served instance's `PartSelf`:
   * `false` once that instance's handles are released (chord marks them
   * with a "released" error). The shared server uses it to prune dead
   * per-instance hosts and fall back to any currently alive instance's
   * host for background work. Absent means "always usable" (static test
   * hosts), and a throwing probe counts as not alive.
   */
  isAlive?(): boolean;
}

// ---------------------------------------------------------------------------
// pi-durable shapes (1.11.0): context token, messages, hooks, tasks.
// ---------------------------------------------------------------------------

/** The opaque chord `Context` token hooks and conversations receive (structural: any object). */
export type Context = object;

export type TaskId = string;
export type ConversationId = string;

export interface TextContent {
  type: "text";
  text: string;
}

/** A non-text content block (tool call, thinking, image, …), structural subset. */
export interface ContentBlock {
  type: string;
  [key: string]: unknown;
}

export interface SystemMessage {
  role: "system";
  content: string | TextContent[];
  timestamp: number;
  /**
   * Host section/tool patch fields (pi-ai system message spelling):
   * `sections` maps a section key to its current tagged text (`null`
   * removes it); `toolsAdded`/`toolsRemoved` are the tool-declaration
   * patches the host appended in `pi.system` entries. The worker's
   * `beforeRequest` must preserve these verbatim — they are how the
   * host delivers section updates and tool (incl. MCP) updates.
   */
  sections?: Record<string, string | null> | undefined;
  toolsAdded?: unknown[] | undefined;
  toolsRemoved?: unknown[] | undefined;
}

export interface UserMessage {
  role: "user";
  content: string | Array<TextContent | ContentBlock>;
  timestamp: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: ContentBlock[];
  timestamp: number;
  /** Provider-reported usage (pi-ai shape); `totalTokens` when the host reports it. */
  usage?:
    | {
        totalTokens?: number | undefined;
        input?: number | undefined;
        output?: number | undefined;
        cacheRead?: number | undefined;
        cacheWrite?: number | undefined;
      }
    | undefined;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: ContentBlock[];
  isError: boolean;
  timestamp: number;
}

/** pi-ai's `Message` union, structural subset. */
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

/** What a generation hook may use (pi-durable `HookApi`, structural subset). */
export interface HookApi {
  readonly conversationId: ConversationId;
  now(): number;
  /**
   * PR #14 §4.2 (real pi-durable `HookApi.models`): the harness's
   * pi-ai model catalog, read at each access. Structural subset —
   * `getModel(provider, modelId)` answers the catalog model (with its
   * real `contextWindow`) when offered. Optional: legacy/fake hooks
   * may not carry it.
   */
  readonly models?: { getModel?(provider: string, modelId: string): { contextWindow?: unknown } | undefined } | undefined;
  /**
   * PR #14 §4.2 (real pi-durable `HookApi.agent`): the conversation's
   * resolved agent — its `model` is a `ModelRef`
   * (`{ provider, modelId }`). Optional on legacy/fake hooks.
   */
  agent?(context: Context): Promise<{ readonly model?: { readonly provider?: unknown; readonly modelId?: unknown } | undefined } | undefined>;
}

/** What an `onRunEnd` hook may use (pi-durable `RunEndApi`, structural subset). */
export interface RunEndApi {
  readonly conversationId: ConversationId;
  now(): number;
}

export type RunFailureReason =
  | "model_error"
  | "no_model"
  | "aborted"
  | "reset"
  | "faulted"
  | "orphaned"
  | "interrupted"
  | "restart_limit"
  | "nothing_to_answer"
  | "turn_limit";

export type RunCut = "aborted" | "faulted" | "orphaned" | "restart_limit";

/** How a run ended, for `onRunEnd` hooks (pi-durable `RunEnd`, verbatim kinds). */
export type RunEnd =
  | {
      readonly kind: "answered";
      readonly taskId: TaskId;
      readonly cut?: RunCut | undefined;
      readonly first?: string | undefined;
      readonly answer?: string | undefined;
      readonly last?: string | undefined;
    }
  | {
      readonly kind: "unanswered";
      readonly reason: RunFailureReason;
      readonly detail?: string | undefined;
      readonly taskId: TaskId;
      readonly first?: string | undefined;
      readonly last?: string | undefined;
    };

/** Hooks of the built-in generation task (pi-durable `GenerationHooks`, subset). */
export interface GenerationHooks {
  beforeRequest(
    request: { readonly messages: readonly Message[] },
    api: HookApi,
    context: Context,
  ): { readonly messages: readonly Message[] } | undefined | Promise<{ readonly messages: readonly Message[] } | undefined>;
  /** Observe-only, never awaited by the host: schedule work, do not block. */
  onRunEnd(end: RunEnd, api: RunEndApi, context: Context): void | Promise<void>;
}

/** Input to `beforeCompact` (pi-durable `CompactionHooks`, structural subset). */
export interface BeforeCompactRequest {
  readonly reason?: string | undefined;
  readonly messages?: readonly Message[] | undefined;
  readonly instructions?: string | undefined;
}

export type BeforeCompactResult =
  | { readonly kind: "summary"; readonly summary: string }
  | { readonly kind: "decline" };

/** Hooks of the built-in compaction task (pi-durable `CompactionHooks`, subset). */
export interface CompactionHooks {
  beforeCompact(
    compaction: BeforeCompactRequest,
    api: HookApi,
    context: Context,
  ): BeforeCompactResult | undefined | Promise<BeforeCompactResult | undefined>;
}

/** A built-in task a hook registration targets, matched by name. */
export interface TaskToken {
  readonly name: string;
}

export const GenerationTask: TaskToken = { name: "pi.generation" };
export const CompactionTask: TaskToken = { name: "pi.compaction" };
/** The built-in tool task (`pi.tool` in pi-durable): `beforeTool` gates every tool call. */
export const ToolTask: TaskToken = { name: "pi.tool" };

/** Built by `hook()`; matches tasks by name. */
export interface HookRegistration {
  readonly task: string;
  readonly handlers: object;
}

/**
 * A tool call as `beforeTool` hooks see it (pi-durable `ToolHookCall`,
 * structural subset): the called tool's name and its arguments as the
 * model sent them.
 */
export interface ToolHookCall {
  readonly id?: string | undefined;
  readonly name: string;
  readonly arguments?: Record<string, unknown> | undefined;
  readonly [field: string]: unknown;
}

/** What a `beforeTool` hook may return: rewritten arguments, or a `block` reason. */
export interface BeforeToolResult {
  readonly arguments?: Record<string, unknown> | undefined;
  readonly block?: string | undefined;
}

/** Hooks of the built-in tool task (pi-durable `ToolHooks`, subset). */
export interface ToolHooks {
  beforeTool(
    call: ToolHookCall,
    api: HookApi,
    context: Context,
  ): BeforeToolResult | undefined | Promise<BeforeToolResult | undefined>;
}

/** Hook handlers for tasks with `task`'s name (pi-durable `define.hook`). */
export function hook<K extends TaskToken>(task: K, handlers: object): HookRegistration {
  return { task: task.name, handlers };
}

/** What a tool execution may use (pi-durable `ToolExecutionApi`, structural subset). */
export interface ToolExecutionApi {
  readonly conversationId: ConversationId;
}

/** What a tool returns (pi-durable `ToolExecutionResult`, structural subset). */
export interface ToolExecutionResult {
  readonly output?: ContentBlock[] | undefined;
  readonly structuredOutput?: unknown;
  readonly isError?: boolean | undefined;
}

/** An executable tool registered in an extension (pi-durable `ToolRegistration`, subset). */
export interface ToolRegistration {
  readonly name: string;
  readonly description: string;
  readonly parameters: {
    readonly type: "object";
    readonly properties?: Readonly<Record<string, unknown>> | undefined;
    readonly required?: readonly string[] | undefined;
    readonly additionalProperties?: boolean | undefined;
  };
  /**
   * JSON-schema of this tool's `structuredOutput` (PR #14 §2; real
   * pi-durable `ToolRegistration.structuredOutputSchema`). REQUIRED
   * whenever `execute` returns `structuredOutput` on success: Pi Roam
   * treats a structured value with no declared schema as invalid
   * structured output and flags the call `isError`. On error results
   * (`isError: true`) `structuredOutput` stays omitted, which the
   * schema contract explicitly allows.
   */
  readonly structuredOutputSchema?: object | undefined;
  execute(
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult>;
}

/** Identity function that types a tool (pi-durable `defineTool`). */
export function defineTool(tool: ToolRegistration): ToolRegistration {
  return tool;
}

/**
 * Input to system-prompt section rendering for one request preparation
 * (pi-durable `PromptInput`, structural subset): `shown` holds the
 * section texts already in effect after replaying the transcript.
 */
export interface PromptInput {
  readonly conversationId: ConversationId;
  /** Sections already in effect after replaying the active transcript. */
  readonly shown: Readonly<Record<string, string>>;
}

/**
 * One system prompt section (pi-durable `PromptSection`, structural
 * subset): rendered in order before each request; the host appends a
 * patch entry only when the rendered text differs from `shown`, and a
 * throwing render keeps the shown text. Tagged by default: the text is
 * wrapped as `<key>\n...\n</key>`, so the key must match
 * `^[a-z][a-z0-9_-]*$`.
 */
export interface PromptSection {
  readonly key: string;
  render(
    input: PromptInput,
    context: Context,
  ): string | undefined | Promise<string | undefined>;
  readonly tag?: boolean | undefined;
}

/** A durable extension: namespaced tools plus task hook registrations. */
export interface Extension {
  readonly name: string;
  readonly tools?: readonly ToolRegistration[] | undefined;
  readonly hooks?: readonly HookRegistration[] | undefined;
  readonly sections?: readonly PromptSection[] | undefined;
}

/** Identity function that types an extension (pi-durable `defineExtension`). */
export function defineExtension(extension: Extension): Extension {
  return extension;
}

/**
 * A Bot session's durable conversation, reached inside the session's own
 * worker through the harness. `compact` admits a manual compaction task
 * and resolves with its `TaskId` (settle it via `Harness.waitForTask`);
 * `reset` admits a `pi.reset` carrying the handoff as a user message.
 * Neither is reachable from the server facet.
 */
export interface DurableConversation {
  readonly id: ConversationId;
  compact(instructions: string | undefined, context: Context): Promise<TaskId>;
  reset(handoff: string | undefined, context: Context): Promise<void>;
  /** Current model context view (pi-durable `Conversation.context`, structural subset). */
  context?(context: Context): Promise<{ readonly messages: readonly Message[] } | undefined>;
}

/**
 * A settled task receipt (pi-durable `SettledTask`, structural subset):
 * `state.status` is terminal — `"completed"` when the task ran its
 * outcome, otherwise `"failed"` / `"aborted"` / `"faulted"` / …. (The
 * graph-view spelling `{ status: "terminal", outcome: { status } }` is
 * also accepted by `compactionSettledCompleted` in the worker.)
 */
export interface SettledTask {
  readonly state: {
    readonly status: string;
    readonly outcome?: { readonly status?: string | undefined } | undefined;
  };
}

/** Durable's harness, structural subset (pi-roam `OpenHarness.durable`). */
export interface Harness {
  conversation(id: ConversationId, context: Context): Promise<DurableConversation | undefined>;
  /** The reserved root (primary) conversation, created when absent (pi-durable `Harness.root`). */
  root?(context: Context): Promise<DurableConversation | undefined>;
  waitForTask(taskId: TaskId, context: Context): Promise<SettledTask>;
}

/** The session's open harness (pi-roam `OpenHarness`, structural subset). */
export interface OpenHarness {
  readonly durable: Harness;
}

/** Resolved steward metrics for one evaluation (internal to the worker/server loop). */
export interface RunEndMetrics {
  /** Current context size in tokens. */
  contextTokens: number;
  /** Context size after an in-place compaction, when known. */
  tokensAfterCompaction?: number | null | undefined;
  /** Usable context budget U, or the model window/reserve it derives from. */
  usableTokens?: number | undefined;
  windowTokens?: number | undefined;
  reserveTokens?: number | undefined;
  hasActiveWork?: boolean | undefined;
  hasUnansweredQuestion?: boolean | undefined;
  hasOpenItems?: boolean | undefined;
  completed?: boolean | undefined;
  isStale?: boolean | undefined;
  /** Structured rollover trigger (PR-13), passed through to the steward. */
  rolloverTrigger?: "manual" | "idle_boundary" | "stale" | "overflow" | "model_switch" | undefined;
  now?: number | undefined;
}

// ---------------------------------------------------------------------------
// Registry tokens: structural stand-ins for the chord `Registry`
// constants Pi Roam provides to facets (`SessionHarness`,
// `HarnessPlugins` from `@earendil-works/pi-roam/v1/worker/harness`)
// and for this plugin's own server bridge. In production the worker
// facet dynamically imports the real tokens from the optional
// `@earendil-works/pi-roam` peer; these local tokens are the fallback
// when the peer is absent (headless Node), and tests inject them
// through a fake `FacetSelf` keyed by token identity.
// ---------------------------------------------------------------------------

/**
 * A chord registry token (structural subset): kind + name + version,
 * SHARED across processes by name+version — every contributor and
 * reader bundles its own copy, so a locally created token with the
 * real name/version is the same registry to a real chord host.
 */
export interface RegistryToken<T> {
  readonly kind: "registry";
  readonly name: string;
  readonly version: number;
  /** Phantom carrier for the contribution type. */
  readonly phantom?: T | undefined;
}

export function createRegistryToken<T>(name: string, version = 1): RegistryToken<T> {
  return markDeclaredContract(Object.freeze({ kind: "registry", name, version }));
}

/**
 * Contracts declared through this module (peer-declared via the real
 * chord/pi-roam APIs when present, or the marked structural fallback
 * when absent). Real chord keeps its own registry and refuses
 * hand-built copies; this `WeakSet` is the same guard for test hosts:
 * `FakeFacetHost.serve` rejects any contract-shaped literal that was
 * not declared here (real peer contracts carry a chord `fingerprint`
 * instead and are accepted by shape).
 */
const declaredContracts = new WeakSet<object>();

export function markDeclaredContract<T extends object>(value: T): T {
  declaredContracts.add(value);
  return value;
}

export function isDeclaredContract(value: unknown): boolean {
  return typeof value === "object" && value !== null && declaredContracts.has(value);
}

/** The open harness registry (real: pi-roam harness contract's `SessionHarness`). */
export const SessionHarness = createRegistryToken<OpenHarness>("pi.harness.session");

/** Extensions installed in every conversation of the session (real: harness contract's `HarnessPlugins`). */
export const HarnessPlugins = createRegistryToken<readonly Extension[]>("pi.harness.plugins");

/** The worker's process values registry (real: pi-roam `WorkerRuntime`, whose `value.session` is the session id). */
export const WorkerRuntime = createRegistryToken<{ readonly session: string }>("pi.worker-runtime");
