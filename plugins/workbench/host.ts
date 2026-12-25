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
}

/** A facet: the setup Pi Roam runs once per host (server per Pi, worker per session, web per tab). */
export interface Facet {
  readonly setup: (host: FacetHost, self: FacetSelf) => void;
}

/** Defines a facet from its setup, by filename convention (`server.ts`/`worker.ts`/`web.tsx`). */
export function defineFacet(setup: Facet["setup"]): Facet {
  return { setup };
}

/** Input for making one Bot session workspace on the host. */
export interface MakeWorkspaceInput {
  name: string;
  /** The Bot's main model, or null for the session defaults. */
  model: string | null;
  /** The bound workspace's directory. */
  location: string;
  /** A Bot session is never shared with rows from above. */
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

/** The host adapter over Pi Roam's `makeWorkspace(SessionWorkspace, …)` and session agents. */
export interface SessionHost {
  makeWorkspace(input: MakeWorkspaceInput): Promise<{ sessionId: string }>;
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
  usage?: { totalTokens?: number | undefined } | undefined;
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

/** Built by `hook()`; matches tasks by name. */
export interface HookRegistration {
  readonly task: string;
  readonly handlers: object;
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
    readonly additionalProperties?: boolean | undefined;
  };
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

/** A durable extension: namespaced tools plus task hook registrations. */
export interface Extension {
  readonly name: string;
  readonly tools?: readonly ToolRegistration[] | undefined;
  readonly hooks?: readonly HookRegistration[] | undefined;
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
