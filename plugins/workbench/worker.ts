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
//   (the sole writer), scoped by the session it runs in (the server
//   reverse-resolves Bot ownership from `api.conversationId`).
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
  hook,
  serverBridge,
  type BeforeCompactRequest,
  type BeforeCompactResult,
  type Context,
  type DurableConversation,
  type Extension,
  type Harness,
  type HookApi,
  type Message,
  type RunEnd,
  type RunEndApi,
  type RunEndMetrics,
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

export interface BotWorkerOptions {
  /** Idle-boundary session identity; hooks/tools use `api.conversationId`. */
  sessionId?: string | undefined;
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
  readonly sessionId: string | undefined;
  private readonly bridge: WorkbenchBridge;
  private readonly harness: Harness;
  private readonly getContextTokens: BotWorkerOptions["getContextTokens"];
  private readonly stewardSignals: (() => Partial<RunEndMetrics>) | undefined;
  private readonly handoffInput: (() => HandoffInput) | undefined;
  private readonly clock: (() => number) | undefined;
  private readonly ambientContext: Context;
  private queue: Promise<void> = Promise.resolve();
  private readonly conversations = new Map<string, DurableConversation>();
  private readonly processedRunEnds = new Set<string>();
  private lastExecutedKey: string | null = null;
  private operationState: OperationState | null = null;
  private lastDecision: StewardDecision | null = null;

  constructor(options: BotWorkerOptions) {
    if (!options.bridge) throw new TypeError("bridge is required");
    if (!options.harness) throw new TypeError("harness is required");
    if (options.sessionId !== undefined && (typeof options.sessionId !== "string" || options.sessionId.trim().length === 0)) {
      throw new TypeError("sessionId must be a non-empty string when provided");
    }
    this.sessionId = options.sessionId;
    this.bridge = options.bridge;
    this.harness = options.harness;
    this.getContextTokens = options.getContextTokens;
    this.stewardSignals = options.stewardSignals;
    this.handoffInput = options.handoffInput;
    this.clock = options.clock;
    this.ambientContext = options.context ?? {};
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
        execute: async (args, api) => {
          const result = await this.bridge.memoryTool(
            api.conversationId,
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
    _context: Context,
  ): Promise<{ messages: Message[] } | undefined> {
    let rendered;
    try {
      rendered = await this.bridge.renderContext(api.conversationId);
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
   * Structured checkpoint for an in-place compaction, as a durable
   * summary decision. Caller instructions win, then the latest steward
   * decision's guidance, then a deterministic checkpoint.
   */
  async beforeCompact(
    compaction: BeforeCompactRequest,
    _api: HookApi,
    _context: Context,
  ): Promise<BeforeCompactResult> {
    return { kind: "summary", summary: this.checkpointText(compaction.instructions) };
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
    const sessionId = this.requireSessionId();
    return this.enqueue(async () => {
      const resolved = await this.resolveMetrics(
        { conversationId: sessionId, now: () => this.clock?.() ?? Date.now() },
        this.ambientContext,
        metrics.contextTokens,
        metrics,
      );
      if (!resolved) return null;
      return this.evaluateAndExecute(sessionId, resolved, this.ambientContext);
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
    const sessionId = this.requireSessionId();
    return this.enqueue(() =>
      this.executeClaimed(decision, sessionId, this.ambientContext, options.tokensAfterCompaction ?? null),
    );
  }

  private async handleRunEnd(
    end: RunEnd,
    api: RunEndApi,
    context: Context,
  ): Promise<StewardDecision | null> {
    if (!runEndAllowsStewardEvaluation(end)) return null;
    if (this.processedRunEnds.has(end.taskId)) return null;
    this.processedRunEnds.add(end.taskId);
    const metrics = await this.resolveMetrics(api, context);
    if (!metrics) return null;
    return this.evaluateAndExecute(api.conversationId, metrics, context);
  }

  private async evaluateAndExecute(
    conversationId: string,
    metrics: RunEndMetrics,
    context: Context,
  ): Promise<StewardDecision> {
    const decision = await this.evaluate(conversationId, metrics);
    this.lastDecision = decision;
    if (decision.action === "none") return decision;
    const key = `${decision.action}:${metrics.contextTokens}`;
    if (this.lastExecutedKey === key) return decision;
    const executed = await this.executeClaimed(
      decision,
      conversationId,
      context,
      metrics.tokensAfterCompaction ?? null,
    );
    if (executed) this.lastExecutedKey = key;
    return decision;
  }

  private async executeClaimed(
    decision: StewardDecision,
    conversationId: string,
    context: Context,
    tokensAfterCompaction: number | null,
  ): Promise<BotSessionRecord | null> {
    this.lastDecision = decision;
    if (decision.action === "none") return null;
    const action = decision.action;
    let state = this.operationState?.action === action ? this.operationState : null;
    if (!state) {
      const claim = await this.bridge.claimStewardOperation(conversationId, {
        action,
        reason: decision.reason,
      });
      if (!claim.granted) return null;
      state = { operationId: claim.operationId, action, executed: false };
      this.operationState = state;
    } else {
      const claim = await this.bridge.claimStewardOperation(conversationId, {
        action,
        reason: decision.reason,
        operationId: state.operationId,
      });
      if (!claim.granted) {
        this.operationState = null;
        return null;
      }
      state.operationId = claim.operationId;
    }
    if (!state.executed) {
      const conversation = await this.resolveConversation(conversationId, context);
      if (action === "compact") {
        const instructions = this.checkpointText(
          decision.compaction?.instructions ?? decision.checkpointGuidance ?? undefined,
        );
        const taskId = await conversation.compact(instructions, context);
        await this.harness.waitForTask(taskId, context);
      } else {
        const handoff =
          decision.handoff ??
          decision.handoffPack?.text ??
          buildHandoffPack(this.handoffInput?.() ?? {}).text;
        await conversation.reset(handoff, context);
      }
      state.executed = true;
    }
    const session =
      action === "compact"
        ? await this.bridge.completeCompaction(conversationId, {
            operationId: state.operationId,
            decision,
            tokensAfter: tokensAfterCompaction,
          })
        : await this.bridge.completeRollover(conversationId, {
            operationId: state.operationId,
            decision,
          });
    this.operationState = null;
    return session;
  }

  private async evaluate(conversationId: string, metrics: RunEndMetrics): Promise<StewardDecision> {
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
    return this.bridge.evaluateSteward(conversationId, input);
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
      tokens = await this.estimateFromConversation(api.conversationId, context);
    }
    if (tokens == null || !Number.isFinite(tokens) || tokens < 0) {
      let pending = false;
      try {
        const session = await this.bridge.botSession(api.conversationId);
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

  private async estimateFromConversation(
    conversationId: string,
    context: Context,
  ): Promise<number | undefined> {
    try {
      const conversation = await this.resolveConversation(conversationId, context);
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

  private requireSessionId(): string {
    if (!this.sessionId) throw new Error("BotWorker requires a sessionId for idle-boundary execution");
    return this.sessionId;
  }

  private async resolveConversation(
    conversationId: string,
    context: Context,
  ): Promise<DurableConversation> {
    const cached = this.conversations.get(conversationId);
    if (cached) return cached;
    const conversation = await this.harness.conversation(conversationId, context);
    if (!conversation) throw new Error(`Unknown conversation: ${conversationId}`);
    this.conversations.set(conversationId, conversation);
    return conversation;
  }
}

export default defineFacet((_host, self) => {
  const open = SessionHarness.read();
  const bridge = serverBridge.read();
  if (!open || !bridge) return;
  const worker = new BotWorker({ bridge, harness: open.durable });
  self.contribute(HarnessPlugins, [worker.extension()]);
});
