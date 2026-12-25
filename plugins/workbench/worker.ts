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
  estimateTokens,
  type BotSessionRecord,
  type HandoffInput,
  type StewardDecision,
  type StewardInput,
} from "../../packages/memory-core/src/index.ts";
import { randomUUID } from "node:crypto";
import { workbenchPlugin } from "./plugin.ts";
import {
  MEMORY_TOOL_NAMES,
  type MemoryToolInput,
  type MemoryToolName,
  type WorkbenchBridge,
} from "./contract.ts";
import {
  CompactionTask,
  defineExtension,
  defineFacet,
  defineTool,
  GenerationTask,
  HarnessPlugins,
  SessionHarness,
  WorkerRuntime,
  WorkbenchBridgeRegistry,
  hook,
  type BeforeCompactRequest,
  type BeforeCompactResult,
  type Context,
  type DurableConversation,
  type Extension,
  type FacetSelf,
  type Harness,
  type HookApi,
  type Message,
  type OpenHarness,
  type RunEnd,
  type RunEndApi,
  type RunEndMetrics,
  type SettledTask,
  type SystemMessage,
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
  harness: Harness;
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
}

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

export class BotWorker {
  readonly sessionId: string;
  private readonly bridge: WorkbenchBridge;
  private readonly harness: Harness;
  private readonly getContextTokens: BotWorkerOptions["getContextTokens"];
  private readonly stewardSignals: (() => Partial<RunEndMetrics>) | undefined;
  private readonly handoffInput: (() => HandoffInput) | undefined;
  private readonly clock: (() => number) | undefined;
  private readonly ambientContext: Context;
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

  constructor(options: BotWorkerOptions) {
    if (!options.bridge) throw new TypeError("bridge is required");
    if (!options.harness) throw new TypeError("harness is required");
    if (typeof options.sessionId !== "string" || options.sessionId.trim().length === 0) {
      throw new TypeError("sessionId must be a non-empty string");
    }
    this.sessionId = options.sessionId;
    this.bridge = options.bridge;
    this.harness = options.harness;
    this.getContextTokens = options.getContextTokens;
    this.stewardSignals = options.stewardSignals;
    this.handoffInput = options.handoffInput;
    this.clock = options.clock;
    this.ambientContext = options.context ?? {};
    this.ownerToken = options.ownerToken ?? randomUUID();
    this.operationLeaseMs = options.operationLeaseMs;
    this.primaryConversationIdOption = options.primaryConversationId;
  }

  /** Resolves when every queued steward operation has settled. */
  whenIdle(): Promise<void> {
    return this.queue;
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
      ],
      tools: this.memoryTools(),
    });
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
        parameters: { type: "object", additionalProperties: true },
        execute: async (args, api, context) => {
          if (!(await this.isPrimaryConversation(api.conversationId, context))) {
            return {
              isError: true,
              output: [{ type: "text", text: "Memory tools are available only in the Bot's primary conversation." }],
            };
          }
          const result = await this.bridge.memoryTool(
            this.sessionId,
            name,
            args as unknown as MemoryToolInput,
          );
          return {
            output: [{ type: "text", text: JSON.stringify(result) }],
            structuredOutput: result,
          };
        },
      }),
    );
  }

  /**
   * Inject memory into this one request: static prefix onto (or after)
   * the system message, epoch snapshot right after it, delta tail
   * before the latest user message — or after trailing tool results,
   * never between an assistant tool call and its results. Returns
   * `undefined` (request unchanged) when the bridge fails.
   */
  async beforeRequest(
    request: { readonly messages: readonly Message[] },
    api: HookApi,
    context: Context,
  ): Promise<{ messages: Message[] } | undefined> {
    if (!(await this.isPrimaryConversation(api.conversationId, context))) return undefined;
    let rendered;
    try {
      rendered = await this.bridge.renderContext(this.sessionId);
    } catch {
      return undefined;
    }
    const timestamp = this.clock?.() ?? Date.now();
    const out: Message[] = request.messages.map((message) => ({ ...message }));
    let systemIndex = out.findIndex((message) => message.role === "system");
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
      systemIndex = 0;
    }
    // Delta placement is computed on the post-system array, before the
    // snapshot insert shifts indices.
    let deltaIndex: number | null = null;
    if (rendered.deltaTail.length > 0 && out.length > 0) {
      const last = out[out.length - 1];
      if (last?.role === "toolResult") {
        deltaIndex = out.length;
      } else {
        let lastUser = -1;
        for (let i = out.length - 1; i >= 0; i -= 1) {
          if (out[i]?.role === "user") {
            lastUser = i;
            break;
          }
        }
        deltaIndex = lastUser >= 0 ? lastUser : out.length;
      }
    }
    const snapshot: Message = {
      role: "user",
      content: `<memory-snapshot epoch="${rendered.epoch}">\n${rendered.epochSnapshot}</memory-snapshot>`,
      timestamp,
    };
    out.splice(systemIndex + 1, 0, snapshot);
    if (deltaIndex !== null) {
      const adjusted = deltaIndex > systemIndex ? deltaIndex + 1 : deltaIndex;
      out.splice(adjusted, 0, { role: "user", content: rendered.deltaTail, timestamp });
    }
    return { messages: out };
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
    compaction: BeforeCompactRequest,
    api: HookApi,
    context: Context,
  ): Promise<BeforeCompactResult | undefined> {
    if (!(await this.isPrimaryConversation(api.conversationId, context))) return undefined;
    try {
      await this.bridge.resolveBot(this.sessionId);
    } catch {
      return undefined;
    }
    const instructions = compaction.instructions?.trim() ? compaction.instructions : undefined;
    if (instructions !== undefined && instructions !== this.stewardCompactionInstructions) {
      return undefined;
    }
    return { kind: "summary", summary: this.checkpointText(this.stewardCompactionInstructions ?? undefined) };
  }

  /**
   * Non-blocking observer (the host never awaits it): schedule steward
   * evaluation on the per-Bot queue and return immediately. Cleanly
   * answered runs evaluate; every other end is skipped per
   * `runEndAllowsStewardEvaluation`.
   */
  onRunEnd(end: RunEnd, api: RunEndApi, context: Context): void {
    void this.enqueue(() => this.handleRunEnd(end, api, context)).catch(() => {});
  }

  /**
   * Idle-boundary evaluation: the awaitable path behind `onRunEnd`, for
   * when the host wakes an idle session (including a persisted pending
   * rollover/compaction recovered after a restart). Serialized with
   * `onRunEnd` work on the same queue; never executes mid-turn.
   */
  async runIdleBoundary(metrics: Partial<RunEndMetrics> = {}): Promise<StewardDecision | null> {
    return this.enqueue(async () => {
      const resolved = await this.resolveMetrics(
        { conversationId: this.sessionId, now: () => this.clock?.() ?? Date.now() },
        this.ambientContext,
        metrics.contextTokens,
        metrics,
      );
      if (!resolved) return null;
      return this.evaluateAndExecute(resolved, this.ambientContext);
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
      this.executeClaimed(decision, this.ambientContext, options.tokensAfterCompaction ?? null),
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
    const metrics = await this.resolveMetrics(api, context);
    if (!metrics) return null;
    return this.evaluateAndExecute(metrics, context);
  }

  private async evaluateAndExecute(
    metrics: RunEndMetrics,
    context: Context,
  ): Promise<StewardDecision> {
    const decision = await this.evaluate(metrics);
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
    if (!state.executed) {
      const conversation = await this.primaryConversation(context);
      if (action === "compact") {
        const instructions = this.checkpointText(
          decision.compaction?.instructions ?? decision.checkpointGuidance ?? undefined,
        );
        // Remember the steward's instructions: `beforeCompact` recognizes
        // a steward compaction by this exact text (the last one issued).
        this.stewardCompactionInstructions = instructions;
        const taskId = await conversation.compact(instructions, context);
        const settled = await this.harness.waitForTask(taskId, context);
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
        await conversation.reset(handoff, context);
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
          });
    this.operationState = null;
    return session;
  }

  private async evaluate(metrics: RunEndMetrics): Promise<StewardDecision> {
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
      turnInProgress: false,
      hasActiveWork: metrics.hasActiveWork,
      hasUnansweredQuestion: metrics.hasUnansweredQuestion,
      hasOpenItems: metrics.hasOpenItems,
      completed: metrics.completed,
      isStale: metrics.isStale,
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

  private async estimateFromConversation(context: Context): Promise<number | undefined> {
    try {
      const conversation = await this.primaryConversation(context);
      const view = await conversation.context?.(context);
      if (!view) return undefined;
      return estimateTokens(view.messages.map(messageText).join("\n"));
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
      const root = await this.harness.root?.(context);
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
      const conversation = await this.harness.conversation(id, context);
      if (conversation) {
        this.conversations.set(id, conversation);
        return conversation;
      }
    }
    const root = await this.harness.root?.(context).catch(() => undefined);
    if (root) {
      this.primaryConversationIdCache = root.id;
      this.conversations.set(root.id, root);
      return root;
    }
    throw new Error(`Unknown primary conversation for bot session: ${this.sessionId}`);
  }
}

/** Registry tokens the production facet resolves (real Pi Roam tokens, or injected test tokens). */
export interface WorkerFacetTokens {
  sessionHarness: unknown;
  harnessPlugins: unknown;
  workerRuntime: unknown;
  bridgeRegistry: unknown;
}

const FALLBACK_TOKENS: WorkerFacetTokens = {
  sessionHarness: SessionHarness,
  harnessPlugins: HarnessPlugins,
  workerRuntime: WorkerRuntime,
  bridgeRegistry: WorkbenchBridgeRegistry,
};

/**
 * Load the real registry tokens from the optional
 * `@earendil-works/pi-roam` peer (`/v1/worker/harness` + `/v1/worker`).
 * Returns `null` when the peer is not installed (headless Node tests);
 * the caller falls back to the local structural tokens. The peer is
 * never a runtime dependency: resolution is a dynamic import of a
 * variable specifier, so bundlers/type-checkers need no installed peer.
 */
async function loadRealWorkerTokens(): Promise<WorkerFacetTokens | null> {
  try {
    const harnessSpec = "@earendil-works/pi-roam/v1/worker/harness";
    const workerSpec = "@earendil-works/pi-roam/v1/worker";
    const harnessModule = (await import(/* @vite-ignore */ harnessSpec)) as Record<string, unknown>;
    const workerModule = (await import(/* @vite-ignore */ workerSpec)) as Record<string, unknown>;
    if (!harnessModule.SessionHarness || !harnessModule.HarnessPlugins) return null;
    return {
      sessionHarness: harnessModule.SessionHarness,
      harnessPlugins: harnessModule.HarnessPlugins,
      workerRuntime: (workerModule.WorkerRuntime as unknown) ?? FALLBACK_TOKENS.workerRuntime,
      bridgeRegistry: FALLBACK_TOKENS.bridgeRegistry,
    };
  } catch {
    return null;
  }
}

/** Test/production injection points for `setupWorkerFacet` (all optional). */
export interface WorkerFacetDeps {
  tokens?: WorkerFacetTokens;
  bridge?: WorkbenchBridge;
  sessionId?: string;
  harness?: Harness;
  primaryConversationId?: string;
}

/**
 * Wire the worker facet against the real Pi Roam registry surface:
 * read the open harness via `self.registry(SessionHarness)`, read this
 * session's id via `self.registry(WorkerRuntime).value.session`, read
 * the server bridge via the `WorkbenchBridgeRegistry` the server facet
 * contributes, then `self.contribute(HarnessPlugins, [extension])`.
 * Missing any piece (harness not open yet, no bridge, unknown session)
 * contributes nothing — the facet simply does not install.
 */
export async function setupWorkerFacet(self: FacetSelf, deps: WorkerFacetDeps = {}): Promise<void> {
  const tokens = deps.tokens ?? (await loadRealWorkerTokens()) ?? FALLBACK_TOKENS;
  const read = <T,>(token: unknown): T | undefined =>
    typeof self.registry === "function" ? self.registry<T>(token).value : undefined;
  const open = deps.harness ? { durable: deps.harness } : read<OpenHarness>(tokens.sessionHarness);
  const bridge = deps.bridge ?? read<WorkbenchBridge>(tokens.bridgeRegistry);
  const runtime = read<{ readonly session?: string }>(tokens.workerRuntime);
  const sessionId = deps.sessionId ?? runtime?.session;
  if (!open?.durable || !bridge || !sessionId) return;
  const worker = new BotWorker({
    sessionId,
    bridge,
    harness: open.durable,
    ...(deps.primaryConversationId !== undefined ? { primaryConversationId: deps.primaryConversationId } : {}),
  });
  self.contribute(tokens.harnessPlugins, [worker.extension()]);
}

export default defineFacet((_host, self) => {
  void setupWorkerFacet(self);
});
