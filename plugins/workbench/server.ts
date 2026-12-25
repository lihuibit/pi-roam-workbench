// The server facet (one per Pi): sole writer of the registries and of
// `events.sqlite`, and the place a Bot's long-lived session is
// created/bound through the host's `makeWorkspace` adapter
// (`SessionHost`, `shared: false`). Session creation is idempotent: an
// already-bound Bot never asks the host again.
//
// PR-4: automatic compaction is disabled for every Bot session through
// the session agent's `setCompaction({ enabled: false })` — immediately
// after creation and again on startup recovery (`startupRecovery`),
// because per-session host settings do not survive a restart on their
// own. Workers reach memory only through the `WorkbenchBridge` this
// class implements; steward decisions are evaluated here (sole writer
// of `bot_sessions`/`parts`/episodes) and executed by the worker.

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
  type MemoryToolResult,
  type RenderedBotContext,
  type WorkbenchBridge,
} from "./contract.ts";
import { defineFacet, type SessionHost } from "./host.ts";
import { WorkbenchStore } from "./store.ts";

export interface WorkbenchServerOptions {
  /** Defaults to `~/.config/pi/workbench/` (see `WorkbenchStore`). */
  dataDir?: string;
  /** Host session creation; required only to create a not-yet-bound Bot session. */
  sessionHost?: SessionHost;
  /** Optional lightweight steward model, consulted only in the gray zone. */
  stewardModelCallback?: StewardModelCallback;
}

/** One idle-fallback sweep outcome for a Bot the host reports as idle. */
export interface IdleBotSweepResult {
  botId: string;
  sessionId: string | null;
  action: StewardAction;
  reason: string;
  /** A switch decision is durably deferred: the worker executes it at its next boundary. */
  pendingRollover: boolean;
  decision: StewardDecision;
}

export interface IdleBotSweepInput {
  /** Bots the host reports idle; the sweep never inspects busy sessions. */
  idleBotIds: readonly string[];
  /** Optional per-Bot steward metrics; a persisted pending rollover needs none. */
  metrics?: Readonly<Record<string, StewardInput>> | undefined;
}

export class WorkbenchServer implements WorkbenchBridge {
  readonly store: WorkbenchStore;
  /** Startup recovery disabling auto-compaction on persisted Bot sessions. */
  readonly startupRecovery: Promise<string[]>;
  private readonly sessionHost: SessionHost | undefined;
  private readonly stewardModelCallback: StewardModelCallback | undefined;
  private readonly pendingSessions = new Map<string, Promise<BotRecord>>();
  private readonly memories = new Map<string, Memory>();
  private readonly stewards = new Map<string, SessionSteward>();

  constructor(options: WorkbenchServerOptions = {}) {
    this.store = new WorkbenchStore(options.dataDir !== undefined ? { dataDir: options.dataDir } : {});
    this.sessionHost = options.sessionHost;
    this.stewardModelCallback = options.stewardModelCallback;
    // Startup recovery: re-disable automatic compaction for every Bot
    // that already has a bound session, so the setting survives restarts.
    // A rejection stays observable through `startupRecovery` for awaiters;
    // the attached catch only prevents an unhandled rejection when nobody
    // awaits it.
    this.startupRecovery = this.recoverBotSessionsOnStartup();
    this.startupRecovery.catch(() => {});
  }

  close(): void {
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

  /**
   * The Bot's long-lived session, creating and binding it on first use.
   * A bound `sessionId` is returned as-is (no host creation call);
   * concurrent calls for one Bot share a single creation. Either way the
   * session agent is told `setCompaction({ enabled: false })`.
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
   * `setCompaction({ enabled: false })` through the session agent.
   * Returns the session ids actually disabled (empty when the host
   * exposes no session agent).
   */
  async recoverBotSessionsOnStartup(): Promise<string[]> {
    const disabled: string[] = [];
    for (const bot of this.store.listBots()) {
      if (bot.sessionId === null) continue;
      this.memoryFor(bot.botId);
      if (await this.disableAutoCompaction(bot.sessionId)) disabled.push(bot.sessionId);
    }
    return disabled;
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
   * exited before the hook fired). A persisted `pending_rollover` is
   * re-decided as `switch`; a fresh `switch` decision is recorded as
   * `pending_rollover` so the worker executes it at its next boundary.
   * The sweep itself never resets a conversation.
   */
  async sweepIdleBotSessions(input: IdleBotSweepInput): Promise<IdleBotSweepResult[]> {
    const results: IdleBotSweepResult[] = [];
    for (const botId of input.idleBotIds) {
      const { bot, memory } = this.memoryFor(botId);
      const sessionId = bot.sessionId ?? botId;
      const pendingBefore = memory.getBotSession()?.pending_rollover != null;
      const supplied = input.metrics?.[botId];
      const decision = await this.stewardFor(botId).decide({
        contextTokens: 0,
        ...supplied,
        botId,
        sessionId,
        turnInProgress: false,
      });
      if (decision.action === "switch" && !pendingBefore) {
        memory.setPendingRollover(decision.reason);
      }
      results.push({
        botId,
        sessionId: bot.sessionId,
        action: decision.action,
        reason: decision.reason,
        pendingRollover: decision.action === "switch",
        decision,
      });
    }
    return results;
  }

  // -- WorkbenchBridge (worker -> server, sole writer) ---------------------

  async renderContext(botId: string): Promise<RenderedBotContext> {
    const { bot, memory } = this.memoryFor(botId);
    const session = memory.getBotSession();
    if (!session) throw new Error(`Unknown bot session for bot: ${botId}`);
    const rendered = memory.render(session.epoch);
    return {
      botId,
      workspaceId: bot.workspaceId,
      part: session.part,
      epoch: session.epoch,
      ...rendered,
    };
  }

  async memoryTool(botId: string, tool: MemoryToolName, input: MemoryToolInput): Promise<MemoryToolResult> {
    if (!(MEMORY_TOOL_NAMES as readonly string[]).includes(tool)) {
      throw new Error(`Unknown memory tool: ${tool}`);
    }
    const { bot, memory } = this.memoryFor(botId);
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

  async evaluateSteward(botId: string, input: StewardInput): Promise<StewardDecision> {
    const { bot } = this.memoryFor(botId);
    return this.stewardFor(botId).decide({
      ...input,
      botId,
      sessionId: bot.sessionId ?? botId,
    });
  }

  async completeCompaction(botId: string, input: CompleteCompactionInput): Promise<BotSessionRecord> {
    if (input.decision.action !== "compact") {
      throw new Error(`completeCompaction requires a compact decision, got: ${input.decision.action}`);
    }
    const { bot, memory } = this.memoryFor(botId);
    const sessionId = bot.sessionId ?? botId;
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
    this.stewardFor(botId).applyDecision(input.decision, {
      episodeId: episode.id,
      tokensAfter: input.tokensAfter ?? undefined,
    });
    return this.requireBotSession(memory, botId);
  }

  async completeRollover(botId: string, input: CompleteRolloverInput): Promise<BotSessionRecord> {
    if (input.decision.action !== "switch") {
      throw new Error(`completeRollover requires a switch decision, got: ${input.decision.action}`);
    }
    const { bot, memory } = this.memoryFor(botId);
    const sessionId = bot.sessionId ?? botId;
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
    this.stewardFor(botId).applyDecision(input.decision, { episodeId: episode.id });
    return this.requireBotSession(memory, botId);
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

  /** Disable automatic compaction via the session agent; false when the host has none. */
  private async disableAutoCompaction(sessionId: string): Promise<boolean> {
    const agent = this.sessionHost?.sessionAgent?.(sessionId);
    if (!agent) return false;
    await agent.setCompaction({ enabled: false });
    return true;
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

// PR-3 skeleton facet: the `WorkbenchServer` class above is the server
// object Pi Roam instantiates per Pi (its constructor runs startup
// recovery); serving it as a local contract lands with the PR-5/PR-6
// host wiring. The store/memory above are already the sole writers.
export default defineFacet((_host, _self) => {});
