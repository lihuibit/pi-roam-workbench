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
  STEWARD_OPERATION_LEASE_MS,
  type BotSessionRecord,
  type HandoffInput,
  type StewardDecision,
  type StewardInput,
} from "../../packages/memory-core/src/index.ts";
import { randomUUID } from "node:crypto";
import { workbenchPlugin } from "./plugin.ts";
import {
  createWorkbenchBridgeClient,
  DELEGATION_TOOL_NAMES,
  isChordContext,
  MEMORY_TOOL_NAMES,
  piRoamPeer,
  resolveBridgeContext,
  WorkbenchBridgeContract,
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
  WorkerRuntime,
  hook,
  type BeforeCompactRequest,
  type BeforeCompactResult,
  type Context,
  type DurableConversation,
  type Extension,
  type FacetHost,
  type Harness,
  type HookApi,
  type Message,
  type OpenHarness,
  type PartSelf,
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

const DELEGATION_TOOL_DESCRIPTIONS: Record<DelegationToolName, string> = {
  delegate_to_agent: messages.en.delegateToAgent,
  check_delegation: messages.en.checkDelegation,
  cancel_delegation: messages.en.cancelDelegation,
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
  /**
   * Shared holder for the active hook/tool chord context: hooks and tool
   * executions record their `context` here so bridge remote calls forward
   * it (falling back to the peer's `BACKGROUND_CONTEXT` — real chord
   * rejects plain `{}` contexts). Wired by `setupWorkerFacet`.
   */
  bridgeContextHolder?: { current: unknown } | undefined;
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
  /** True only while this worker executes its own steward `conversation.compact(...)`. */
  private stewardCompactionInFlight = false;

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
    this.bridgeContextHolder = options.bridgeContextHolder;
    this.ownerToken = options.ownerToken ?? randomUUID();
    this.operationLeaseMs = options.operationLeaseMs;
    this.primaryConversationIdOption = options.primaryConversationId;
  }

  /** Resolves when every queued steward operation has settled. */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  /** Forward this hook/tool call's chord context to the bridge client supplier. */
  private noteBridgeContext(context: Context): void {
    if (this.bridgeContextHolder) this.bridgeContextHolder.current = context;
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
      tools: [...this.memoryTools(), ...this.delegationTools()],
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
          this.noteBridgeContext(context);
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
   * The three Bot-to-agent delegation tools (PR-5), primary-conversation
   * only like the memory tools. Execution crosses the server bridge
   * scoped by the calling session — the server reverse-resolves Bot
   * ownership from it, so a Bot can only ever act on its own delegations.
   */
  delegationTools(): ToolRegistration[] {
    return DELEGATION_TOOL_NAMES.map((name) =>
      defineTool({
        name,
        description: DELEGATION_TOOL_DESCRIPTIONS[name],
        parameters: { type: "object", additionalProperties: true },
        execute: async (args, api, context) => {
          this.noteBridgeContext(context);
          if (!(await this.isPrimaryConversation(api.conversationId, context))) {
            return {
              isError: true,
              output: [{ type: "text", text: "Delegation tools are available only in the Bot's primary conversation." }],
            };
          }
          const result =
            name === "delegate_to_agent"
              ? await this.bridge.delegateToAgent(this.sessionId, {
                  workspaceId: (args.workspaceId as string | null | undefined) ?? undefined,
                  role: args.role as "dev" | "review" | "research",
                  brief: args.brief as string,
                  model: (args.model as string | null | undefined) ?? undefined,
                })
              : name === "check_delegation"
                ? await this.bridge.checkDelegation(this.sessionId, {
                    execId: (args.execId as string | null | undefined) ?? undefined,
                    limit: (args.limit as number | null | undefined) ?? undefined,
                  })
                : await this.bridge.cancelDelegation(this.sessionId, {
                    execId: args.execId as string,
                  });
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
    this.noteBridgeContext(context);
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
      return await this.harness.waitForTask(taskId, context);
    } finally {
      clearInterval(timer);
    }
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
}

/**
 * Synchronous facet wiring, exactly as real Pi Roam 1.11.0 / chord
 * exposes it: `setup` serves the host-lifetime local object via
 * `host.serve(...)`; the host runs its factory with a `PartSelf`
 * (once the object is live — registries parked until usable), and the
 * factory reads `SessionHarness` + `WorkerRuntime` via
 * `self.registry(token).value`, gets the server bridge through
 * `self.get(WorkbenchBridgeContract, { session })`, and synchronously
 * `self.contribute(HarnessPlugins, [extension])`. No async work and no
 * dynamic import precede the contribution, so `setup` never returns
 * before the extension is installed. Registry/contract tokens are
 * shared by name+version, so the local structural tokens ARE the real
 * registries to a chord host (every plugin bundles its own copy).
 * Missing harness/session contributes nothing (the object stays idle
 * and is retried on its next attempt).
 */
export function setupWorkerFacet(host: FacetHost, deps: WorkerFacetDeps = {}): void {
  host.serve(BotSessionObject, (_params: unknown, self: PartSelf) => {
    const open = deps.harness ? { durable: deps.harness } : self.registry<OpenHarness>(SessionHarness).value;
    const runtime = self.registry<{ readonly session?: string }>(WorkerRuntime).value;
    const sessionId = deps.sessionId ?? runtime?.session;
    if (!open?.durable || !sessionId) return {};
    // Bridge remote calls forward the active hook/tool context when it is
    // a valid chord context, else the explicit supplier's, else the
    // peer's BACKGROUND_CONTEXT — real chord rejects a plain `{}`.
    const bridgeContextHolder: { current: unknown } = { current: undefined };
    const bridge =
      deps.bridge ??
      createWorkbenchBridgeClient(
        self.get(WorkbenchBridgeContract, { session: sessionId }) as unknown as WorkbenchBridgeReference,
        () =>
          resolveBridgeContext(
            isChordContext(bridgeContextHolder.current)
              ? bridgeContextHolder.current
              : deps.context?.(),
          ),
      );
    const worker = new BotWorker({
      sessionId,
      bridge,
      bridgeContextHolder,
      harness: open.durable,
      ...(deps.primaryConversationId !== undefined ? { primaryConversationId: deps.primaryConversationId } : {}),
    });
    self.contribute(HarnessPlugins, [worker.extension()]);
    return {};
  });
}

export default defineFacet((host, _self) => {
  setupWorkerFacet(host);
});
