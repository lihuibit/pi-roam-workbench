// The server facet (one per Pi): sole writer of the registries and of
// `events.sqlite`, and the place a Bot's long-lived session is
// created/bound through the host's `makeWorkspace` adapter
// (`SessionHost`, `shared: false`). Session creation is idempotent: an
// already-bound Bot never asks the host again.
//
// PR-4: automatic compaction is disabled for every Bot session through
// the session agent's `setCompaction({ conversation, compaction })` —
// immediately after creation and again on startup recovery
// (`startupRecovery`), because per-session host settings do not survive
// a restart on their own. Workers reach memory only through the
// `WorkbenchBridge` this class implements, scoped by `sessionId`
// (reverse-resolved in the registry); steward decisions are evaluated
// here (sole writer of `bot_sessions`/`parts`/episodes/operations) and
// executed by the worker.

import {
  openMemory,
  type BotSessionRecord,
  type ListEpisodesInput,
  type Memory,
  type MemoryQueryInput,
  type MemoryReadInput,
  type MemorySearchInput,
  type SessionSteward,
  type StewardAction,
  type StewardDecision,
  type StewardInput,
  type StewardModelCallback,
} from "../../packages/memory-core/src/index.ts";
import {
  MEMORY_TOOL_NAMES,
  type BotRecord,
  type CompleteCompactionInput,
  type CompleteRolloverInput,
  type MemoryBookmarkInput,
  type MemoryBookmarkResult,
  type MemoryToolInput,
  type MemoryToolName,
  WorkbenchBridgeContract,
  type MarkStewardOperationExecutedInput,
  type MemoryToolResult,
  type ReleaseStewardOperationInput,
  type RenderedBotContext,
  type ResolvedBot,
  type StewardOperationClaim,
  type StewardOperationClaimInput,
  type WorkbenchBridge,
  type WorkbenchBridgeCallArgs,
} from "./contract.ts";
import {
  defineFacet,
  type Facet,
  type FacetHost,
  type SessionHost,
} from "./host.ts";
import { WorkbenchStore } from "./store.ts";

/** How long a timer-sweep `onBotIdle` notification suppresses repeats for the same operation. */
export const IDLE_SWEEP_NOTIFY_TTL_MS = 30_000;

/** Queries the host for a Bot's current context usage; `undefined` means unavailable. */
export type BotContextUsageSource = (
  bot: BotRecord,
) => Promise<number | undefined> | number | undefined;

export interface WorkbenchServerOptions {
  /** Defaults to `~/.config/pi/workbench/` (see `WorkbenchStore`). */
  dataDir?: string;
  /** Host session creation; required only to create a not-yet-bound Bot session. */
  sessionHost?: SessionHost;
  /** Optional lightweight steward model, consulted only in the gray zone. */
  stewardModelCallback?: StewardModelCallback;
  /** Real context-usage source for the idle sweep; absent results skip evaluation. */
  contextUsage?: BotContextUsageSource;
  /** Bots the host reports idle, for timer-driven sweeps without an explicit source. */
  listIdleBots?: (() => Promise<readonly string[]> | readonly string[]) | undefined;
  /** Wake hook: invoked after a timer sweep records pending steward work for a Bot. */
  onBotIdle?: ((botId: string, sessionId: string, result: IdleBotSweepResult) => void | Promise<void>) | undefined;
}

/** Per-Bot outcome of startup recovery; one Bot's failure never aborts the rest. */
export interface StartupRecoveryResult {
  /** Session ids whose auto-compaction was disabled. */
  disabled: string[];
  failed: Array<{ botId: string; error: string }>;
  /** Bot ids with a bound session but no session agent on this host. */
  missing: string[];
}

/** One idle-fallback sweep outcome for a Bot the host reports as idle. */
export interface IdleBotSweepResult {
  botId: string;
  sessionId: string | null;
  action: StewardAction;
  reason: string;
  /** A switch decision is durably deferred: the worker executes it at its next boundary. */
  pendingRollover: boolean;
  /** A compact decision is durably recorded: the worker executes it at its next boundary. */
  pendingCompaction: boolean;
  /** The claimed operation backing a pending decision, when one was claimed/recorded. */
  operationId: string | null;
  /** Usage the decision was based on; `null` when unavailable (evaluation skipped). */
  contextTokens: number | null;
  decision: StewardDecision | null;
}

export interface IdleBotSweepInput {
  /** Bots the host reports idle; the sweep never inspects busy sessions. */
  idleBotIds: readonly string[];
  /** Optional per-Bot steward metrics; explicit `contextTokens` win over the usage source. */
  metrics?: Readonly<Record<string, StewardInput>> | undefined;
}

export class WorkbenchServer implements WorkbenchBridge {
  readonly store: WorkbenchStore;
  /** Startup recovery disabling auto-compaction on persisted Bot sessions. */
  readonly startupRecovery: Promise<StartupRecoveryResult>;
  /** Last timer-sweep failure, when it is not thrown to a caller. */
  lastIdleSweepError: Error | null = null;
  private readonly sessionHost: SessionHost | undefined;
  private readonly stewardModelCallback: StewardModelCallback | undefined;
  private readonly contextUsage: BotContextUsageSource | undefined;
  private readonly listIdleBots: WorkbenchServerOptions["listIdleBots"];
  private readonly onBotIdle: WorkbenchServerOptions["onBotIdle"];
  private readonly pendingSessions = new Map<string, Promise<BotRecord>>();
  private readonly memories = new Map<string, Memory>();
  private readonly stewards = new Map<string, SessionSteward>();
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Last `onBotIdle` notification per pending-operation key (timer dedup). */
  private readonly notifiedSweepKeys = new Map<string, number>();

  constructor(options: WorkbenchServerOptions = {}) {
    this.store = new WorkbenchStore(options.dataDir !== undefined ? { dataDir: options.dataDir } : {});
    this.sessionHost = options.sessionHost;
    this.stewardModelCallback = options.stewardModelCallback;
    this.contextUsage = options.contextUsage;
    this.listIdleBots = options.listIdleBots;
    this.onBotIdle = options.onBotIdle;
    // Startup recovery: re-disable automatic compaction for every Bot
    // that already has a bound session, so the setting survives restarts.
    // Failures are isolated per Bot inside the recovery summary.
    this.startupRecovery = this.recoverBotSessionsOnStartup();
    this.startupRecovery.catch(() => {});
  }

  close(): void {
    this.stopIdleSweep();
    for (const memory of this.memories.values()) {
      try {
        memory.close();
      } catch {
        // already closed
      }
    }
    this.memories.clear();
    this.stewards.clear();
    this.store.close();
  }

  /** Stop the idle sweep timer (if any) and close the server. */
  dispose(): void {
    this.close();
  }

  /**
   * The Bot's long-lived session, creating and binding it on first use.
   * A bound `sessionId` is returned as-is (no host creation call);
   * concurrent calls for one Bot share a single creation. Either way the
   * session agent is told `setCompaction({ enabled: false })` for the
   * bound conversation.
   */
  ensureBotSession(botId: string): Promise<BotRecord> {
    const bot = this.store.getBot(botId);
    if (!bot) return Promise.reject(new Error(`Unknown bot: ${botId}`));
    if (bot.sessionId !== null) {
      const sessionId = bot.sessionId;
      return this.disableAutoCompaction(sessionId).then(() => this.store.getBot(bot.botId) ?? bot);
    }
    const pending = this.pendingSessions.get(bot.botId);
    if (pending) return pending;
    const creation = this.createBotSession(bot).finally(() => {
      this.pendingSessions.delete(bot.botId);
    });
    this.pendingSessions.set(bot.botId, creation);
    return creation;
  }

  /**
   * Startup recovery: for every registered Bot that already has a bound
   * `sessionId`, ensure its steward row exists and re-apply
   * `setCompaction({ conversation, compaction: { enabled: false } })`
   * through the session agent. Each Bot is isolated: a throwing agent
   * lands in `failed`, a missing agent in `missing`, and recovery always
   * continues with the remaining Bots.
   */
  async recoverBotSessionsOnStartup(): Promise<StartupRecoveryResult> {
    const result: StartupRecoveryResult = { disabled: [], failed: [], missing: [] };
    for (const bot of this.store.listBots()) {
      if (bot.sessionId === null) continue;
      try {
        this.memoryFor(bot.botId);
        const agent = this.sessionHost?.sessionAgent?.(bot.sessionId);
        const conversation = this.sessionHost?.primaryConversationKey?.(bot.sessionId);
        if (!agent || conversation === undefined) {
          result.missing.push(bot.botId);
          continue;
        }
        await agent.setCompaction({ conversation, compaction: { enabled: false } });
        result.disabled.push(bot.sessionId);
      } catch (error) {
        result.failed.push({
          botId: bot.botId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return result;
  }

  /**
   * Record a manual rollover request (workbench button/command). The
   * server only persists `pending_rollover`; the Bot's worker executes
   * `conversation.reset` at its next run-end/idle boundary — never
   * mid-turn, never from here.
   */
  requestBotRollover(botId: string, reason = "manual"): BotSessionRecord {
    const { memory } = this.memoryFor(botId);
    return memory.setPendingRollover(reason);
  }

  /**
   * Idle fallback sweep (host timer, or directly in tests): catch Bot
   * sessions whose `onRunEnd` evaluation was missed (e.g. the process
   * exited before the hook fired). Context usage comes from explicit
   * metrics or the injected host usage source; when neither yields a
   * value the Bot is reported unavailable instead of being judged at
   * zero tokens. `switch` and `compact` decisions are persisted as
   * pending intent (operation + pending column) for the worker to
   * execute at its next boundary. The sweep itself never resets or
   * compacts a conversation.
   */
  async sweepIdleBotSessions(input: IdleBotSweepInput): Promise<IdleBotSweepResult[]> {
    const results: IdleBotSweepResult[] = [];
    for (const botId of input.idleBotIds) {
      const { bot, memory } = this.memoryFor(botId);
      const sessionId = bot.sessionId ?? botId;
      const supplied = input.metrics?.[botId];
      let contextTokens = supplied?.contextTokens;
      if (contextTokens == null && this.contextUsage) {
        try {
          contextTokens = (await this.contextUsage(bot)) ?? undefined;
        } catch {
          contextTokens = undefined;
        }
      }
      const sessionBefore = memory.getBotSession();
      const hasPending =
        sessionBefore != null &&
        (sessionBefore.pending_rollover != null || sessionBefore.pending_compaction != null);
      if (contextTokens == null && !hasPending) {
        results.push({
          botId,
          sessionId: bot.sessionId,
          action: "none",
          reason: `Context usage unavailable for bot ${botId}; idle sweep skipped steward evaluation`,
          pendingRollover: false,
          pendingCompaction: false,
          operationId: null,
          contextTokens: null,
          decision: null,
        });
        continue;
      }
      const decision = await this.stewardFor(botId).decide({
        ...supplied,
        contextTokens: contextTokens ?? 0,
        botId,
        sessionId,
        turnInProgress: false,
      });
      let pendingRollover = false;
      let pendingCompaction = false;
      let operationId: string | null = null;
      if (decision.action === "switch" || decision.action === "compact") {
        const claim = memory.claimStewardOperation({
          action: decision.action,
          reason: decision.reason,
          initialState: "pending",
        });
        operationId = claim.operation.operation_id;
        pendingRollover = decision.action === "switch" && claim.operation.action === "switch";
        pendingCompaction = decision.action === "compact" && claim.operation.action === "compact";
      }
      results.push({
        botId,
        sessionId: bot.sessionId,
        action: decision.action,
        reason: decision.reason,
        pendingRollover,
        pendingCompaction,
        operationId,
        contextTokens: contextTokens ?? 0,
        decision,
      });
    }
    return results;
  }

  /**
   * Start the periodic idle sweep. An explicit idle-bot source is
   * required — the `source` argument or the `listIdleBots` host option —
   * because sweeping every bound Bot would wake busy sessions. Each tick
   * sweeps that source and wakes Bots with pending steward work through
   * `onBotIdle` so their workers execute at the next boundary; repeat
   * notifications for the same pending operation are deduplicated until
   * the operation changes, completes, or its notification ages out
   * (lease-scale). Tick failures are recorded on `lastIdleSweepError`,
   * never thrown into the timer.
   */
  startIdleSweep(
    intervalMs: number,
    source?: () => IdleBotSweepInput | Promise<IdleBotSweepInput>,
  ): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(`Invalid idle sweep interval: ${intervalMs}`);
    }
    if (!source && !this.listIdleBots) {
      throw new Error(
        "startIdleSweep requires an explicit idle-bot source: pass `source` or configure the `listIdleBots` host option",
      );
    }
    this.stopIdleSweep();
    const tick = async (): Promise<void> => {
      try {
        const input = source ? await source() : await this.defaultSweepInput();
        const results = await this.sweepIdleBotSessions(input);
        for (const result of results) {
          if (result.sessionId === null) continue;
          const key = `${result.botId}\0${result.operationId ?? result.action}`;
          if (!result.pendingRollover && !result.pendingCompaction && result.action === "none") {
            this.notifiedSweepKeys.delete(key);
            continue;
          }
          const notifiedAt = this.notifiedSweepKeys.get(key);
          if (notifiedAt !== undefined && Date.now() - notifiedAt < IDLE_SWEEP_NOTIFY_TTL_MS) continue;
          this.notifiedSweepKeys.set(key, Date.now());
          try {
            await this.onBotIdle?.(result.botId, result.sessionId, result);
          } catch (error) {
            this.lastIdleSweepError = error instanceof Error ? error : new Error(String(error));
          }
        }
        this.lastIdleSweepError = null;
      } catch (error) {
        this.lastIdleSweepError = error instanceof Error ? error : new Error(String(error));
      }
    };
    this.idleSweepTimer = setInterval(() => {
      void tick();
    }, intervalMs);
    this.idleSweepTimer.unref?.();
  }

  stopIdleSweep(): void {
    if (this.idleSweepTimer !== null) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
  }

  // -- WorkbenchBridge (worker -> server, sole writer) ---------------------

  async resolveBot(sessionId: string): Promise<ResolvedBot> {
    const bot = this.resolveBotRecord(sessionId);
    return { botId: bot.botId, workspaceId: bot.workspaceId, sessionId: bot.sessionId ?? sessionId };
  }

  async botSession(sessionId: string): Promise<BotSessionRecord> {
    const { memory } = this.memoryForSession(sessionId);
    return this.requireBotSession(memory, sessionId);
  }

  async renderContext(sessionId: string): Promise<RenderedBotContext> {
    const { bot, memory } = this.memoryForSession(sessionId);
    const session = this.requireBotSession(memory, bot.botId);
    const rendered = memory.render(session.epoch);
    return {
      botId: bot.botId,
      workspaceId: bot.workspaceId,
      part: session.part,
      epoch: session.epoch,
      ...rendered,
    };
  }

  async memoryTool(
    sessionId: string,
    tool: MemoryToolName,
    input: MemoryToolInput,
  ): Promise<MemoryToolResult> {
    if (!(MEMORY_TOOL_NAMES as readonly string[]).includes(tool)) {
      throw new Error(`Unknown memory tool: ${tool}`);
    }
    const { bot, memory } = this.memoryForSession(sessionId);
    switch (tool) {
      case "memory_search":
        return memory.memory_search(input as MemorySearchInput);
      case "memory_read":
        return memory.memory_read(input as MemoryReadInput);
      case "memory_episodes":
        return memory.memory_episodes(input as ListEpisodesInput);
      case "memory_query":
        return memory.memory_query(input as MemoryQueryInput);
      case "memory_bookmark":
        return this.bookmark(memory, bot, input as MemoryBookmarkInput);
    }
    throw new Error(`Unknown memory tool: ${tool}`);
  }

  async evaluateSteward(sessionId: string, input: StewardInput): Promise<StewardDecision> {
    const { bot } = this.memoryForSession(sessionId);
    return this.stewardFor(bot.botId).decide({
      ...input,
      botId: bot.botId,
      sessionId,
    });
  }

  async claimStewardOperation(
    sessionId: string,
    input: StewardOperationClaimInput,
  ): Promise<StewardOperationClaim> {
    const { memory } = this.memoryForSession(sessionId);
    const result = memory.claimStewardOperation({
      action: input.action,
      reason: input.reason ?? null,
      operationId: input.operationId ?? null,
      ownerToken: input.ownerToken ?? null,
      leaseMs: input.leaseMs ?? null,
    });
    const session = memory.getBotSession();
    return {
      operationId: result.operation.operation_id,
      action: result.operation.action,
      state: result.operation.state,
      granted: result.granted,
      epoch: session?.epoch ?? result.operation.expected_epoch,
      part: session?.part ?? result.operation.expected_part,
    };
  }

  async markStewardOperationExecuted(
    sessionId: string,
    input: MarkStewardOperationExecutedInput,
  ): Promise<BotSessionRecord> {
    const { bot, memory } = this.memoryForSession(sessionId);
    this.operationFor(memory, bot, input.operationId);
    memory.markStewardOperationExecuted(input.operationId);
    return this.requireBotSession(memory, bot.botId);
  }

  async releaseStewardOperation(
    sessionId: string,
    input: ReleaseStewardOperationInput,
  ): Promise<BotSessionRecord> {
    const { bot, memory } = this.memoryForSession(sessionId);
    this.operationFor(memory, bot, input.operationId);
    memory.releaseStewardOperation(input.operationId);
    return this.requireBotSession(memory, bot.botId);
  }

  async completeCompaction(
    sessionId: string,
    input: CompleteCompactionInput,
  ): Promise<BotSessionRecord> {
    if (input.decision.action !== "compact") {
      throw new Error(`completeCompaction requires a compact decision, got: ${input.decision.action}`);
    }
    const { bot, memory } = this.memoryForSession(sessionId);
    const operation = this.claimedOperation(memory, bot, input.operationId, "compact");
    if (operation.state === "completed") return this.requireBotSession(memory, bot.botId);
    this.assertExpectedState(memory, bot, operation);

    const instructions =
      input.decision.compaction?.instructions ?? input.decision.checkpointGuidance ?? input.decision.reason;
    const event = memory.append({
      actor: "system",
      kind: "compaction",
      content: instructions,
      sessionId,
      meta: { reason: input.decision.reason },
    });
    const episode = memory.createEpisode({
      kind: "chat_segment",
      title: "Compaction checkpoint",
      summary: event.content,
      startEventId: event.id,
      endEventId: event.id,
      sessionId,
    });
    this.stewardFor(bot.botId).applyDecision(input.decision, {
      episodeId: episode.id,
      tokensAfter: input.tokensAfter ?? undefined,
    });
    memory.completeStewardOperation(operation.operation_id);
    return this.requireBotSession(memory, bot.botId);
  }

  async completeRollover(
    sessionId: string,
    input: CompleteRolloverInput,
  ): Promise<BotSessionRecord> {
    if (input.decision.action !== "switch") {
      throw new Error(`completeRollover requires a switch decision, got: ${input.decision.action}`);
    }
    const { bot, memory } = this.memoryForSession(sessionId);
    const operation = this.claimedOperation(memory, bot, input.operationId, "switch");
    if (operation.state === "completed") return this.requireBotSession(memory, bot.botId);
    this.assertExpectedState(memory, bot, operation);

    const handoff = input.decision.handoff ?? input.decision.handoffPack?.text ?? input.decision.reason;
    const event = memory.append({
      actor: "system",
      kind: "rollover",
      content: handoff,
      sessionId,
      meta: { reason: input.decision.reason },
    });
    const episode = memory.createEpisode({
      kind: "chat_segment",
      title: "Part rollover",
      summary: event.content,
      startEventId: event.id,
      endEventId: event.id,
      sessionId,
    });
    // `applyDecision` for `switch` advances part + epoch and clears any
    // persisted `pending_rollover` in the same transaction.
    this.stewardFor(bot.botId).applyDecision(input.decision, { episodeId: episode.id });
    memory.completeStewardOperation(operation.operation_id);
    return this.requireBotSession(memory, bot.botId);
  }

  // -- internals -------------------------------------------------------------

  private async createBotSession(bot: BotRecord): Promise<BotRecord> {
    if (!this.sessionHost) {
      throw new Error(`No session host configured; cannot create a session for bot: ${bot.botId}`);
    }
    const workspace = this.store.getWorkspace(bot.workspaceId);
    if (!workspace) throw new Error(`Unknown workspace: ${bot.workspaceId}`);
    const made = await this.sessionHost.makeWorkspace({
      name: bot.name,
      model: bot.mainModel,
      location: workspace.dir,
      shared: false,
    });
    const sessionId: unknown = made?.sessionId;
    if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
      throw new Error(`Session host returned an invalid (empty) session id for bot: ${bot.botId}`);
    }
    const bound = this.store.bindBotSessionId(bot.botId, sessionId);
    await this.disableAutoCompaction(bound.sessionId ?? sessionId);
    this.memoryFor(bound.botId);
    return this.store.getBot(bound.botId) ?? bound;
  }

  /**
   * Disable automatic compaction via the session agent for the session's
   * PRIMARY conversation (`ConversationKey` from the host adapter —
   * never the raw Pi Roam `sessionId` cast as a key). False when the
   * host has no agent or cannot name the primary conversation.
   */
  private async disableAutoCompaction(sessionId: string): Promise<boolean> {
    const agent = this.sessionHost?.sessionAgent?.(sessionId);
    if (!agent) return false;
    const conversation = this.sessionHost?.primaryConversationKey?.(sessionId);
    if (conversation === undefined) return false;
    await agent.setCompaction({ conversation, compaction: { enabled: false } });
    return true;
  }

  private async defaultSweepInput(): Promise<IdleBotSweepInput> {
    if (!this.listIdleBots) {
      throw new Error(
        "startIdleSweep requires an explicit idle-bot source: pass `source` or configure the `listIdleBots` host option",
      );
    }
    return { idleBotIds: [...(await this.listIdleBots())] };
  }

  private operationFor(memory: Memory, bot: BotRecord, operationId: string) {
    const operation = memory.getStewardOperation(operationId);
    if (!operation) throw new Error(`Unknown steward operation: ${operationId}`);
    if (operation.bot_id !== bot.botId) {
      throw new Error(`Steward operation ${operationId} belongs to bot ${operation.bot_id}, not ${bot.botId}`);
    }
    return operation;
  }

  private claimedOperation(
    memory: Memory,
    bot: BotRecord,
    operationId: string,
    action: "compact" | "switch",
  ) {
    const operation = this.operationFor(memory, bot, operationId);
    if (operation.action !== action) {
      throw new Error(`Steward operation ${operationId} is a ${operation.action}, not a ${action}`);
    }
    return operation;
  }

  private assertExpectedState(
    memory: Memory,
    bot: BotRecord,
    operation: { operation_id: string; expected_epoch: number; expected_part: number },
  ): void {
    const session = this.requireBotSession(memory, bot.botId);
    if (operation.expected_epoch !== session.epoch || operation.expected_part !== session.part) {
      throw new Error(
        `Stale steward operation ${operation.operation_id}: expected epoch ${operation.expected_epoch}/part ${operation.expected_part}, current epoch ${session.epoch}/part ${session.part}`,
      );
    }
  }

  private bookmark(memory: Memory, bot: BotRecord, input: MemoryBookmarkInput): MemoryBookmarkResult {
    const note: unknown = input?.note;
    if (typeof note !== "string" || note.trim().length === 0) {
      throw new TypeError("memory_bookmark requires a non-empty note");
    }
    const eventId = input.event_id;
    if (eventId != null && (!Number.isInteger(eventId) || eventId <= 0)) {
      throw new TypeError(`memory_bookmark event_id must be a positive integer, got: ${eventId}`);
    }
    const event = memory.append({
      actor: "bot",
      kind: "bookmark",
      content: note,
      sessionId: bot.sessionId ?? bot.botId,
      ...(eventId != null ? { meta: { eventId } } : {}),
    });
    return { bookmarkEventId: event.id };
  }

  private resolveBotRecord(sessionId: string): BotRecord {
    const bot = this.store.listBots().find((candidate) => candidate.sessionId === sessionId);
    if (!bot) throw new Error(`Unknown bot session: ${sessionId}`);
    return bot;
  }

  private requireBotSession(memory: Memory, botId: string): BotSessionRecord {
    const session = memory.getBotSession();
    if (!session) throw new Error(`Unknown bot session for bot: ${botId}`);
    return session;
  }

  /**
   * The server-side memory for one Bot, bound to the Bot's registry
   * `workspaceId` (never a worker-supplied claim). Opening it also
   * ensures the `bot_sessions` steward row at the bound session id.
   */
  private memoryFor(botId: string): { bot: BotRecord; memory: Memory } {
    const bot = this.store.getBot(botId);
    if (!bot) throw new Error(`Unknown bot: ${botId}`);
    let memory = this.memories.get(botId);
    if (!memory) {
      memory = openMemory({ botId, workspaceId: bot.workspaceId, root: this.store.dataDir });
      this.memories.set(botId, memory);
    }
    memory.ensureBotSession({ sessionId: bot.sessionId ?? botId });
    return { bot, memory };
  }

  private memoryForSession(sessionId: string): { bot: BotRecord; memory: Memory } {
    const bot = this.resolveBotRecord(sessionId);
    return this.memoryFor(bot.botId);
  }

  private stewardFor(botId: string): SessionSteward {
    const { bot, memory } = this.memoryFor(botId);
    const sessionId = bot.sessionId ?? botId;
    const key = `${botId}\0${sessionId}`;
    let steward = this.stewards.get(key);
    if (!steward) {
      steward = memory.createSteward({
        sessionId,
        ...(this.stewardModelCallback ? { modelCallback: this.stewardModelCallback } : {}),
      });
      this.stewards.set(key, steward);
    }
    return steward;
  }
}

/**
 * The bridge implementation served on the contract: one method per
 * `WorkbenchBridge` member, dispatching the wire args (`{ sessionId, … }`)
 * to the server object (the sole writer). The factory runs per addressed
 * session in real chord; the implementation is the same server either way.
 */
export function workbenchBridgeImplementation(
  bridge: WorkbenchBridge,
): Record<string, (args: WorkbenchBridgeCallArgs, context: object) => Promise<unknown>> {
  return {
    resolveBot: async (args) => bridge.resolveBot(args.sessionId),
    botSession: async (args) => bridge.botSession(args.sessionId),
    renderContext: async (args) => bridge.renderContext(args.sessionId),
    memoryTool: async (args) =>
      bridge.memoryTool(
        args.sessionId,
        args.tool as MemoryToolName,
        args.input as MemoryToolInput,
      ),
    evaluateSteward: async (args) =>
      bridge.evaluateSteward(args.sessionId, args.input as StewardInput),
    claimStewardOperation: async (args) =>
      bridge.claimStewardOperation(
        args.sessionId,
        args.input as StewardOperationClaimInput,
      ),
    markStewardOperationExecuted: async (args) =>
      bridge.markStewardOperationExecuted(
        args.sessionId,
        args.input as MarkStewardOperationExecutedInput,
      ),
    releaseStewardOperation: async (args) =>
      bridge.releaseStewardOperation(
        args.sessionId,
        args.input as ReleaseStewardOperationInput,
      ),
    completeCompaction: async (args) =>
      bridge.completeCompaction(args.sessionId, args.input as CompleteCompactionInput),
    completeRollover: async (args) =>
      bridge.completeRollover(args.sessionId, args.input as CompleteRolloverInput),
  };
}

/**
 * Serve the workbench bridge contract on this server host
 * (`host.serve(WorkbenchBridgeContract, factory)`), so worker facets in
 * session processes reach it through contract references — the real
 * cross-process path. The server object is the one Pi Roam instantiates
 * per Pi; its constructor runs startup recovery.
 */
export function serveWorkbenchBridge(host: FacetHost, bridge: WorkbenchBridge): void {
  host.serve(WorkbenchBridgeContract, () => workbenchBridgeImplementation(bridge));
}

/** The server facet (one per Pi): builds the server and serves its bridge contract. */
export function createServerFacet(
  makeServer: () => WorkbenchBridge = () => new WorkbenchServer(),
): Facet {
  return defineFacet((host, _self) => {
    serveWorkbenchBridge(host, makeServer());
  });
}

export default createServerFacet();
