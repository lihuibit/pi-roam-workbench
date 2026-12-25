// The worker facet (one per Bot session): PR-4 memory injection, the
// five memory tools, and the Session Steward execution loop.
//
// Boundaries that matter here:
// - A worker never opens `events.sqlite` or `registry.sqlite`; every
//   read/write crosses the typed `WorkbenchBridge` to the server facet
//   (the sole writer), scoped to this Bot's `botId`/`workspaceId`.
// - `beforeRequest` only rewrites this one request: the injected
//   static prefix, epoch snapshot, and delta tail are never written to
//   the durable transcript, and within one epoch the prefix + snapshot
//   are byte-for-byte stable (only `deltaTail` moves).
// - Compaction and rollover execute only here, on this session's own
//   durable conversation (`conversation.compact` / `conversation.reset`);
//   the server records intent (`pending_rollover`) and outcomes
//   (episode + epoch/part advance), never a reset itself.

import {
  buildCheckpointGuidance,
  buildHandoffPack,
  type BotSessionRecord,
  type HandoffInput,
  type StewardDecision,
  type StewardInput,
} from "../../packages/memory-core/src/index.ts";
import {
  MEMORY_TOOL_NAMES,
  type MemoryToolInput,
  type MemoryToolName,
  type WorkbenchBridge,
} from "./contract.ts";
import {
  defineFacet,
  type BeforeCompactInput,
  type BeforeRequestInput,
  type DurableConversation,
  type RequestMessage,
  type RunEndMetrics,
  type ToolRegistry,
  type WorkerFacetHost,
  type WorkerHooks,
} from "./host.ts";
import { messages } from "./messages.ts";

const TOOL_DESCRIPTIONS: Record<MemoryToolName, string> = {
  memory_search: messages.en.memorySearch,
  memory_read: messages.en.memoryRead,
  memory_episodes: messages.en.memoryEpisodes,
  memory_query: messages.en.memoryQuery,
  memory_bookmark: messages.en.memoryBookmark,
};

export interface BotWorkerOptions {
  botId: string;
  /** The Bot's bound workspace; the server re-derives it from the registry. */
  workspaceId: string;
  bridge: WorkbenchBridge;
  conversation: DurableConversation;
  tools: ToolRegistry;
  /** Current context size, when the host knows it before `onRunEnd` metrics arrive. */
  getContextTokens?: (() => number) | undefined;
  /** Structured goal/decisions/open-items material for checkpoints and handoffs. */
  handoffInput?: (() => HandoffInput) | undefined;
  clock?: (() => number) | undefined;
}

export class BotWorker {
  readonly botId: string;
  readonly workspaceId: string;
  private readonly bridge: WorkbenchBridge;
  private readonly conversation: DurableConversation;
  private readonly tools: ToolRegistry;
  private readonly getContextTokens: (() => number) | undefined;
  private readonly handoffInput: (() => HandoffInput) | undefined;
  private readonly clock: (() => number) | undefined;
  private lastDecision: StewardDecision | null = null;

  constructor(options: BotWorkerOptions) {
    if (typeof options.botId !== "string" || options.botId.trim().length === 0) {
      throw new TypeError("botId must be a non-empty string");
    }
    if (typeof options.workspaceId !== "string" || options.workspaceId.trim().length === 0) {
      throw new TypeError("workspaceId must be a non-empty string");
    }
    this.botId = options.botId;
    this.workspaceId = options.workspaceId;
    this.bridge = options.bridge;
    this.conversation = options.conversation;
    this.tools = options.tools;
    this.getContextTokens = options.getContextTokens;
    this.handoffInput = options.handoffInput;
    this.clock = options.clock;
  }

  /** The generation hooks to register with this session's harness. */
  hooks(): WorkerHooks {
    return {
      beforeRequest: (input) => this.beforeRequest(input),
      beforeCompact: (input) => this.beforeCompact(input),
      onRunEnd: (metrics) => this.onRunEnd(metrics),
    };
  }

  /**
   * Register the four read-only memory tools plus `memory_bookmark`,
   * bound to this Bot. Execution goes through the server bridge, so
   * `memory_bookmark` appends via the sole writer and reads are scoped
   * to `(botId, workspaceId)` server-side.
   */
  registerMemoryTools(): MemoryToolName[] {
    for (const name of MEMORY_TOOL_NAMES) {
      this.tools.register({
        name,
        description: TOOL_DESCRIPTIONS[name],
        execute: async (input) =>
          this.bridge.memoryTool(this.botId, name, input as unknown as MemoryToolInput),
      });
    }
    return [...MEMORY_TOOL_NAMES];
  }

  /**
   * Inject memory into this one request: static prefix onto the system
   * message, epoch snapshot right after it, delta tail just before the
   * latest message. Input messages are cloned, never mutated; on any
   * bridge failure the request goes out uninjected rather than failing.
   */
  async beforeRequest(input: BeforeRequestInput): Promise<RequestMessage[]> {
    const original = input.messages;
    let rendered;
    try {
      rendered = await this.bridge.renderContext(this.botId);
    } catch {
      return [...original];
    }
    const out = original.map((message) => ({ ...message }));
    const snapshot: RequestMessage = {
      role: "user",
      content: `<memory-snapshot epoch="${rendered.epoch}">\n${rendered.epochSnapshot}</memory-snapshot>`,
    };
    let systemIndex = out.findIndex((message) => message.role === "system");
    if (systemIndex >= 0) {
      const system = out[systemIndex];
      if (system) {
        out[systemIndex] = { ...system, content: `${system.content}\n\n${rendered.staticPrefix}` };
      }
    } else {
      out.unshift({ role: "system", content: rendered.staticPrefix });
      systemIndex = 0;
    }
    out.splice(systemIndex + 1, 0, snapshot);
    if (rendered.deltaTail.length > 0) {
      const delta: RequestMessage = { role: "user", content: rendered.deltaTail };
      if (original.length > 0) {
        out.splice(out.length - 1, 0, delta);
      } else {
        out.push(delta);
      }
    }
    return out;
  }

  /**
   * Structured checkpoint text for an in-place compaction. Caller
   * instructions win, then the latest steward decision's guidance, then
   * a deterministic checkpoint built from the handoff material.
   */
  async beforeCompact(input: BeforeCompactInput = {}): Promise<string> {
    if (input.instructions && input.instructions.trim().length > 0) return input.instructions;
    const decision = this.lastDecision;
    if (decision?.compaction?.instructions) return decision.compaction.instructions;
    if (decision?.checkpointGuidance) return decision.checkpointGuidance;
    return buildCheckpointGuidance(this.handoffInput?.() ?? {});
  }

  /**
   * Run-end steward evaluation: ask the server (sole writer of steward
   * state) for a decision with the latest usage metrics, then execute
   * it locally. A persisted `pending_rollover` surfaces here as a
   * `switch` at the turn boundary.
   */
  async onRunEnd(metrics: RunEndMetrics): Promise<StewardDecision> {
    const decision = await this.evaluate(metrics);
    this.lastDecision = decision;
    if (decision.action !== "none") {
      await this.executeDecision(decision, {
        tokensAfterCompaction: metrics.tokensAfterCompaction ?? null,
      });
    }
    return decision;
  }

  /**
   * Idle-boundary evaluation: the same path as `onRunEnd`, for when the
   * host wakes an idle session (including a persisted `pending_rollover`
   * recovered after a restart). Never executes mid-turn.
   */
  async runIdleBoundary(metrics: Partial<RunEndMetrics> = {}): Promise<StewardDecision> {
    return this.onRunEnd({
      ...metrics,
      contextTokens: metrics.contextTokens ?? this.getContextTokens?.() ?? 0,
    });
  }

  /**
   * Execute a steward decision on this session's durable conversation,
   * then report completion to the server, which records the episode
   * and advances epoch (compact) or part + epoch (switch, clearing
   * `pending_rollover`). Returns the persisted Bot session, or null
   * for a `none` decision.
   */
  async executeDecision(
    decision: StewardDecision,
    options: { tokensAfterCompaction?: number | null | undefined } = {},
  ): Promise<BotSessionRecord | null> {
    this.lastDecision = decision;
    if (decision.action === "none") return null;
    if (decision.action === "compact") {
      const instructions = await this.beforeCompact({
        instructions: decision.compaction?.instructions ?? decision.checkpointGuidance ?? undefined,
      });
      await this.conversation.compact(instructions);
      return this.bridge.completeCompaction(this.botId, {
        decision,
        tokensAfter: options.tokensAfterCompaction ?? null,
      });
    }
    const handoff =
      decision.handoff ??
      decision.handoffPack?.text ??
      buildHandoffPack(this.handoffInput?.() ?? {}).text;
    await this.conversation.reset(handoff);
    return this.bridge.completeRollover(this.botId, { decision });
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
      botId: this.botId,
    };
    return this.bridge.evaluateSteward(this.botId, input);
  }
}

export default defineFacet((host, _self) => {
  const workerHost = host as WorkerFacetHost;
  const { botId, workspaceId, sessionId, bridge, sessionHarness, tools } = workerHost;
  if (!botId || !workspaceId || !sessionId || !bridge || !sessionHarness || !tools) return;
  const worker = new BotWorker({
    botId,
    workspaceId,
    bridge,
    conversation: sessionHarness.conversation(sessionId),
    tools,
    getContextTokens: workerHost.contextTokens,
    handoffInput: workerHost.handoffInput,
  });
  worker.registerMemoryTools();
  workerHost.registerHooks?.(worker.hooks());
});
