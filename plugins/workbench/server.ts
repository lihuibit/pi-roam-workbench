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
//
// PR-5: Bot-to-agent delegation. `delegate_to_agent` persists the
// `delegations` row (`creating`, request_id = exec_id) and the brief
// event BEFORE any host side effect, then creates the execution
// session (`makeWorkspace` bound to the target workspace's directory,
// `shared: false`) and dispatches via `SessionControl.send`. A
// serialized reconciler (`reconcileDelegations`, timer-backed by
// `startDelegationReconciler`, also run on startup) recovers `creating`
// rows, finishes `running` rows from `SessionControl.answer`, and
// delivers each terminal summary to the Bot exactly once
// (`requestId = "result:" + exec_id`, `delivered` flipped only after
// the send succeeds). `cancelled` is a lock reconciliation never breaks.

import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, rmdirSync } from "node:fs";
import {
  MAX_COGNITION_HISTORY,
  openMemory,
  type BotIdentityInfo,
  type BotSessionRecord,
  type DelegationRecord,
  type DelegationRole,
  type DelegationStatus,
  type DelegationTerminalStatus,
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
  WorkbenchUiContract,
  type BotHeaderView,
  type BotProfileInput,
  type BotProfileView,
  type BotRecord,
  type ConventionLayer,
  type CognitionPanelView,
  type CognitionRollbackResult,
  type ConventionsView,
  type CreateBotInput,
  type CreateWorkspaceAgentSessionInput,
  type CreateWorkspaceBotInput,
  type CreateWorkspaceInput,
  type HandOffAgentSessionInput,
  type HandOffAgentSessionResult,
  type LayeredConventionsView,
  type SaveConventionsResult,
  type SaveLayerConventionsResult,
  type WorkbenchBotView,
  type WorkbenchSnapshot,
  type WorkbenchUiMethodName,
  type WorkspaceRecord,
  type WorkspaceSessionListItem,
  type WorkspaceSessionRecord,
  type CancelDelegationInput,
  type CheckDelegationInput,
  type CheckDelegationResult,
  type CompleteCompactionInput,
  type CompleteRolloverInput,
  type DelegateToAgentInput,
  type DelegationResult,
  type DelegationView,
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
  type PartSelf,
  type SessionControlAnswerRecord,
  type SessionControlAnswerResult,
  type SessionControlAuthor,
  type SessionHost,
} from "./host.ts";
import {
  createPiRoamSessionHost,
  piRoamEnvironmentsPeer,
  piRoamServerPeer,
  piRoamSessionsPeer,
  ServerRuntimeToken,
  type PiRoamServerRuntimeValue,
} from "./piroam-host.ts";
import { workbenchPlugin } from "./plugin.ts";
import { WorkbenchStore } from "./store.ts";

/** How long a timer-sweep `onBotIdle` notification suppresses repeats for the same operation. */
export const IDLE_SWEEP_NOTIFY_TTL_MS = 30_000;

/** Queries the host for a Bot's current context usage; `undefined` means unavailable. */
export type BotContextUsageSource = (
  bot: BotRecord,
) => Promise<number | undefined> | number | undefined;

/**
 * The production delegation-reconciler interval (`setInterval` ms):
 * finished execution sessions are noticed, completed and delivered on
 * this cadence, so a Bot never waits forever on a `running` row.
 */
export const DEFAULT_DELEGATION_RECONCILE_INTERVAL_MS = 1_000;

/**
 * Startup grace for a dispatched execution session: an `idle` session
 * with no matching answer is NOT failed until the session has either
 * been observed `working` (then idle-without-answer is a real empty
 * end) or this window has elapsed since dispatch (a session that
 * never started). Without it, a 1s reconciler would fail a session
 * that simply has not begun processing yet.
 */
export const DEFAULT_DELEGATION_STARTUP_GRACE_MS = 30_000;

/** Recent executions per Bot carried in one sidebar snapshot. */
export const SNAPSHOT_EXECUTIONS_PER_BOT = 20;

/** History versions shown (and kept) in the cognition panel. */
export const MAX_HISTORY_SHOWN = MAX_COGNITION_HISTORY;

export interface WorkbenchServerOptions {
  /** Defaults to `~/.config/pi/workbench/` (see `WorkbenchStore`). */
  dataDir?: string;
  /**
   * Host session creation; required only to create a not-yet-bound Bot
   * session. Either a fixed host (direct construction; its lifetime is
   * the caller's) or a supplier read at every use — the production
   * facet passes a supplier returning the currently ALIVE Served
   * instance's per-instance host, never a host captured from the first
   * instance (its `PartSelf` handles are released on unmount).
   */
  sessionHost?: SessionHost | (() => SessionHost | undefined);
  /**
   * When set (> 0), the delegation reconciler timer starts with the
   * server and stops on `close()`/`dispose()` — the production default
   * facet always sets it. Left unset (direct construction in tests),
   * `reconcileDelegations()` runs only on manual/startup sweeps.
   * `0` explicitly disables it.
   */
  delegationReconcileIntervalMs?: number;
  /**
   * How long a just-dispatched execution session may stay `idle` with
   * no answer before it is failed as never-started (see
   * `DEFAULT_DELEGATION_STARTUP_GRACE_MS`). `0` restores immediate
   * idle classification (deterministic tests).
   */
  delegationStartupGraceMs?: number;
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

/** One delegation's outcome in a reconciliation sweep. */
export interface ReconcileDelegationOutcome {
  execId: string;
  botId: string;
  /** Status after this sweep (terminal rows report their terminal status). */
  status: DelegationStatus;
  /** What this sweep did: dispatched a recovered brief, finished, delivered, or left it unchanged. */
  action: "dispatched" | "done" | "failed" | "stopped" | "delivered" | "unchanged";
  delivered: boolean;
  error: string | null;
}

/** The result of one `reconcileDelegations()` sweep. */
export interface ReconcileDelegationsResult {
  scanned: number;
  outcomes: ReconcileDelegationOutcome[];
}

/** The plugin author every server-placed `SessionControl` input carries. */
export function workbenchSessionAuthor(): SessionControlAuthor {
  return { kind: "plugin", plugin: workbenchPlugin.name, name: "Workbench" };
}

/** Collapse whitespace and truncate to a concise one-line summary (never a raw log/diff dump). */
export function conciseDelegationSummary(text: string, max = 500): string {
  const collapsed = String(text ?? "").replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * Whether a `SessionControl.answer` record is the final answer to OUR
 * dispatched brief. Real answers carry the author of the input they
 * followed and its message time. BOTH signals are checked strictly:
 * a present timestamp must never precede the delegation's creation
 * (an earlier stamp belongs to an earlier input, even when the author
 * is this plugin — a stale prior answer must not be misattributed),
 * a present author must be this plugin, and an answer with NEITHER
 * author nor timestamp proves nothing about our brief, so it never
 * matches.
 */
export function delegationAnswerMatches(
  answer: SessionControlAnswerRecord,
  delegation: Pick<DelegationRecord, "created_at">,
): boolean {
  if (!answer || typeof answer.text !== "string" || answer.text.trim().length === 0) return false;
  const hasTimestamp = typeof answer.at === "number" && answer.at > 0;
  if (hasTimestamp && delegation.created_at > 0 && answer.at < delegation.created_at) return false;
  const author = answer.author;
  if (author != null) {
    return author.kind === "plugin" && author.plugin === workbenchPlugin.name;
  }
  return hasTimestamp;
}

/** Whether a `SessionControl.answer` result shows a run still in progress. */
function delegationAnswerIsWorking(answer: SessionControlAnswerResult): boolean {
  const state = String(answer?.state ?? "").toLowerCase();
  const run = String(answer?.run ?? "").toLowerCase();
  return (
    state === "working" ||
    state === "busy" ||
    state === "running" ||
    run === "working" ||
    run === "busy" ||
    run === "running"
  );
}

/** The newest answer belonging to the delegation's brief, if any (answers are oldest-first). */
export function matchingDelegationAnswer(
  answers: readonly SessionControlAnswerRecord[],
  delegation: Pick<DelegationRecord, "created_at">,
): SessionControlAnswerRecord | undefined {
  let found: SessionControlAnswerRecord | undefined;
  for (const answer of answers ?? []) {
    if (delegationAnswerMatches(answer, delegation)) found = answer;
  }
  return found;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Per-call `SessionHost` carried through the async context of one RPC:
 * every Served instance wraps its dispatch in ITS OWN host (built from
 * that instance's `PartSelf`), so a call always uses the currently
 * alive instance's handles — never a host cached from an instance that
 * has since unmounted (its handles then throw "released").
 */
const sessionHostContext = new AsyncLocalStorage<SessionHost>();

/**
 * Remove a layer directory only when it still holds nothing (the
 * rollback of a just-created, never-used Bot/workspace layer).
 * Best-effort: any content or filesystem error leaves the tree intact.
 */
function removeDirIfEmpty(dir: string): void {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // Absent or non-empty: keep it.
  }
}

/** Whether a host is usable right now; a throwing/absent probe means alive (static hosts). */
function sessionHostIsAlive(host: SessionHost): boolean {
  try {
    return host.isAlive?.() !== false;
  } catch {
    return false;
  }
}

export class WorkbenchServer implements WorkbenchBridge {
  readonly store: WorkbenchStore;
  /** Startup recovery disabling auto-compaction on persisted Bot sessions. */
  readonly startupRecovery: Promise<StartupRecoveryResult>;
  /** Last timer-sweep failure, when it is not thrown to a caller. */
  lastIdleSweepError: Error | null = null;
  /** Last reconciliation failure, when it is not thrown to a caller. */
  lastReconcileError: Error | null = null;
  private readonly sessionHostOption: SessionHost | (() => SessionHost | undefined) | undefined;
  /**
   * Per-instance hosts registered by Served-instance factories
   * (newest last). Only pure server state is shared across instances;
   * chord handles bound to one instance's `PartSelf` never outlive
   * that instance in a cache — dead entries are pruned on resolution.
   */
  private readonly activeSessionHosts = new Set<SessionHost>();
  private readonly stewardModelCallback: StewardModelCallback | undefined;
  private readonly contextUsage: BotContextUsageSource | undefined;
  private readonly listIdleBots: WorkbenchServerOptions["listIdleBots"];
  private readonly onBotIdle: WorkbenchServerOptions["onBotIdle"];
  private readonly pendingSessions = new Map<string, Promise<BotRecord>>();
  private readonly memories = new Map<string, Memory>();
  /** Workspace each cached Memory was opened for; a rebind reopens it (see `memoryFor`). */
  private readonly memoryWorkspaceIds = new Map<string, string>();
  private readonly stewards = new Map<string, SessionSteward>();
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Last `onBotIdle` notification per pending-operation key (timer dedup). */
  private readonly notifiedSweepKeys = new Map<string, number>();
  private delegationTimer: ReturnType<typeof setInterval> | null = null;
  /** In-flight dispatch per delegation; concurrent delegate/sweep calls for one `exec_id` coalesce onto it. */
  private readonly dispatchInFlight = new Map<string, Promise<string | null>>();
  /** Delegations whose execution session a sweep has observed in `working` state. */
  private readonly delegationObservedWorking = new Set<string>();
  /** Dispatch time (epoch ms) per delegation this process dispatched; restart fallback is the row's `created_at`. */
  private readonly delegationDispatchedAt = new Map<string, number>();
  private readonly delegationStartupGraceMs: number;
  /** In-flight reconciliation sweep; concurrent callers coalesce onto it (serialized sweeps). */
  private reconcileInFlight: Promise<ReconcileDelegationsResult> | null = null;
  /** Last dispatch/delivery failure per delegation (pending rows awaiting recovery). */
  private readonly delegationErrors = new Map<string, string>();

  constructor(options: WorkbenchServerOptions = {}) {
    this.store = new WorkbenchStore(options.dataDir !== undefined ? { dataDir: options.dataDir } : {});
    this.sessionHostOption = options.sessionHost;
    this.stewardModelCallback = options.stewardModelCallback;
    this.contextUsage = options.contextUsage;
    this.listIdleBots = options.listIdleBots;
    this.onBotIdle = options.onBotIdle;
    const startupGraceMs = options.delegationStartupGraceMs ?? DEFAULT_DELEGATION_STARTUP_GRACE_MS;
    if (!Number.isFinite(startupGraceMs) || startupGraceMs < 0) {
      throw new RangeError(`Invalid delegation startup grace: ${options.delegationStartupGraceMs}`);
    }
    this.delegationStartupGraceMs = startupGraceMs;
    // Startup recovery: re-disable automatic compaction for every Bot
    // that already has a bound session, so the setting survives restarts,
    // and run delegation crash recovery (creating/running/undelivered
    // rows from before the crash are resumed and delivered once).
    // Failures are isolated per Bot inside the recovery summary. The
    // sweep starts on a microtask, not synchronously: the production
    // facet constructs this shared server and synchronously registers
    // the first Served instance's per-instance session host right
    // after construction, and recovery must resolve THAT host (an
    // alive `PartSelf`'s), never a headless snapshot from before
    // registration.
    this.startupRecovery = Promise.resolve().then(() => this.recoverBotSessionsOnStartup());
    this.startupRecovery.catch(() => {});
    // Production servers pass an interval and reconcile on a timer for
    // their whole lifetime (a finished execution session must reach
    // its Bot without anyone remembering to sweep); `close()` stops it.
    const reconcileIntervalMs = options.delegationReconcileIntervalMs;
    if (reconcileIntervalMs !== undefined && reconcileIntervalMs !== 0) {
      this.startDelegationReconciler(reconcileIntervalMs);
    }
  }

  /**
   * Register one Served instance's per-instance session host (built
   * from that instance's `PartSelf` handles). Returns the unregister
   * function; background work (reconciler/idle sweep) resolves the
   * newest still-alive registered host, so it never touches a
   * released instance's handles. Dead hosts are pruned on resolution
   * (chord gives no reliable dispose notification to prune eagerly).
   */
  registerSessionHost(host: SessionHost): () => void {
    this.activeSessionHosts.add(host);
    this.pruneDeadSessionHosts();
    return () => {
      this.activeSessionHosts.delete(host);
    };
  }

  /** Drop registered hosts whose `PartSelf` liveness probe reports released. */
  private pruneDeadSessionHosts(): void {
    for (const host of this.activeSessionHosts) {
      if (!sessionHostIsAlive(host)) this.activeSessionHosts.delete(host);
    }
  }

  /**
   * The host for the current call, by precedence: the per-call host of
   * the dispatching Served instance (async context), then the newest
   * alive registered per-instance host (background timers), then the
   * configured supplier/fixed host. A released instance's host is
   * never returned when any alive alternative exists.
   */
  resolveSessionHost(): SessionHost | undefined {
    const perCall = sessionHostContext.getStore();
    if (perCall && sessionHostIsAlive(perCall)) return perCall;
    const registered = [...this.activeSessionHosts].reverse();
    for (const host of registered) {
      if (sessionHostIsAlive(host)) return host;
      this.activeSessionHosts.delete(host);
    }
    const option = this.sessionHostOption;
    if (typeof option === "function") {
      try {
        const supplied = (option as () => SessionHost | undefined)();
        if (supplied && sessionHostIsAlive(supplied)) return supplied;
      } catch {
        // A throwing supplier (released instance) falls through to none.
      }
      return undefined;
    }
    if (option && sessionHostIsAlive(option)) return option;
    return undefined;
  }

  /** The currently resolvable session host (diagnostics/tests); same rules as call-time resolution. */
  currentSessionHost(): SessionHost | undefined {
    return this.resolveSessionHost();
  }

  /**
   * Run `run` with `host` as this call's session host (the bridge/UI
   * dispatchers wrap every RPC of their Served instance like this).
   * The host reaches every nested server step — session creation,
   * compaction disabling, delegation dispatch/delivery — through the
   * async context, while background timers outside any call resolve
   * an alive registered host instead.
   */
  async runWithSessionHost<T>(host: SessionHost, run: () => Promise<T> | T): Promise<T> {
    return sessionHostContext.run(host, run);
  }

  close(): void {
    this.stopIdleSweep();
    this.stopDelegationReconciler();
    this.activeSessionHosts.clear();
    this.delegationObservedWorking.clear();
    this.delegationDispatchedAt.clear();
    for (const memory of this.memories.values()) {
      try {
        memory.close();
      } catch {
        // already closed
      }
    }
    this.memories.clear();
    this.memoryWorkspaceIds.clear();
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
  ensureBotSession(botId: string, sessionHost?: SessionHost): Promise<BotRecord> {
    if (sessionHost) {
      return this.runWithSessionHost(sessionHost, () => this.ensureBotSession(botId));
    }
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
   * continues with the remaining Bots. Finally, delegation crash
   * recovery runs one serialized reconciliation sweep: `creating` rows
   * resume creation/dispatch with the same idempotency keys, `running`
   * rows finish from the execution session's answer, and terminal
   * undelivered rows deliver their summary exactly once — the crash
   * cases a restart must not lose or duplicate.
   */
  async recoverBotSessionsOnStartup(): Promise<StartupRecoveryResult> {
    const result: StartupRecoveryResult = { disabled: [], failed: [], missing: [] };
    for (const bot of this.store.listBots()) {
      if (bot.sessionId === null) continue;
      try {
        this.memoryFor(bot.botId);
        const sessionHost = this.resolveSessionHost();
        const agent = sessionHost?.sessionAgent?.(bot.sessionId);
        const conversation = sessionHost?.primaryConversationKey?.(bot.sessionId);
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
    try {
      await this.reconcileDelegations();
    } catch {
      // Reconciliation isolates per-delegation failures; a wholesale
      // failure here (e.g. closed store during shutdown) must not
      // rewrite the compaction recovery summary.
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

  // -- Bot-to-agent delegation (PR-5, sole writer) ---------------------------

  /**
   * `delegate_to_agent`, scoped by the calling Bot's session. Step 1
   * (durability before side effects): append the brief event and persist
   * the `delegations` row (`creating`, `request_id = exec_id`,
   * `delivered = 0`). Step 2: create the execution session bound to the
   * target workspace's directory and dispatch with
   * `requestId = exec_id`. A step-2 failure leaves the row `creating`
   * for crash recovery/reconciliation and returns its view with
   * `error` set — the delegation is never lost or half-tracked.
   */
  async delegateToAgent(sessionId: string, input: DelegateToAgentInput): Promise<DelegationResult> {
    const { bot, memory } = this.memoryForSession(sessionId);
    if (!input || typeof input !== "object") throw new TypeError("delegate_to_agent requires an input object");
    const role = input.role;
    if (role !== "dev" && role !== "review" && role !== "research") {
      throw new RangeError(`Invalid delegation role: ${String(role)} (expected dev, review, or research)`);
    }
    const brief = input.brief;
    if (typeof brief !== "string" || brief.trim().length === 0) {
      throw new TypeError("delegate_to_agent requires a non-empty brief");
    }
    const workspaceId =
      input.workspaceId != null && String(input.workspaceId).trim().length > 0
        ? String(input.workspaceId).trim()
        : bot.workspaceId;
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`Unknown workspace: ${workspaceId}`);
    if (input.model != null && typeof input.model !== "string") {
      throw new TypeError("delegate_to_agent model must be a string");
    }
    const explicitModel =
      typeof input.model === "string" && input.model.trim().length > 0 ? input.model.trim() : null;
    const model = explicitModel ?? this.defaultDelegationModel(bot, workspace, role);
    const session = this.requireBotSession(memory, bot.botId);
    const botSession = bot.sessionId ?? sessionId;

    const briefEvent = memory.append({
      actor: "bot",
      kind: "agent_brief",
      content: brief,
      sessionId: botSession,
      workspaceId,
      meta: { role, workspaceId, model },
    });
    const delegation = memory.createDelegation({
      botId: bot.botId,
      botSession,
      workspaceId,
      role,
      briefEvent: briefEvent.id,
      dispatchedPart: session.part,
    });
    const error = await this.dispatchDelegation(memory, delegation);
    const current = memory.getDelegation(delegation.exec_id) ?? delegation;
    return this.delegationView(memory, current, error);
  }

  /**
   * `check_delegation`, scoped to the calling Bot: another Bot's row is
   * indistinguishable from missing (hidden) — never leaked, never
   * mutated. Without `execId`, lists this Bot's recent delegations.
   */
  async checkDelegation(sessionId: string, input: CheckDelegationInput = {}): Promise<CheckDelegationResult> {
    const { bot, memory } = this.memoryForSession(sessionId);
    const args = input ?? {};
    const execId = args.execId != null && String(args.execId).trim().length > 0 ? String(args.execId).trim() : null;
    if (execId !== null) {
      const delegation = memory.getDelegation(execId);
      if (!delegation || delegation.bot_id !== bot.botId) {
        return { delegation: null, delegations: [] };
      }
      const view = this.delegationView(memory, delegation);
      return { delegation: view, delegations: [view] };
    }
    const limit =
      args.limit == null ? 20 : Math.max(1, Math.min(100, Math.floor(Number(args.limit)) || 20));
    const delegations = memory
      .listDelegations({ botId: bot.botId, limit })
      .map((delegation) => this.delegationView(memory, delegation));
    return { delegation: null, delegations };
  }

  /**
   * `cancel_delegation`, scoped to the calling Bot. Locks the row as
   * `cancelled` FIRST (so reconciliation can never overwrite it), then
   * stops the execution session when one was created. Idempotent when
   * already cancelled; a terminal row is returned unchanged (its real
   * status is the refusal). Another Bot's delegation reads unknown.
   */
  async cancelDelegation(sessionId: string, input: CancelDelegationInput): Promise<DelegationResult> {
    const { bot, memory } = this.memoryForSession(sessionId);
    const execId = input?.execId != null ? String(input.execId).trim() : "";
    if (execId.length === 0) throw new TypeError("cancel_delegation requires a non-empty execId");
    const delegation = memory.getDelegation(execId);
    if (!delegation || delegation.bot_id !== bot.botId) {
      throw new Error(`Unknown delegation for this bot: ${execId}`);
    }
    if (delegation.status === "cancelled") {
      // Idempotent re-cancel: already locked (and already stopped) — a
      // second cancel must not stop the execution session again.
      return this.delegationView(memory, delegation);
    }
    const cancelled = memory.cancelDelegation(execId);
    if (cancelled.status !== "cancelled") {
      return this.delegationView(memory, cancelled);
    }
    this.forgetDelegationTracking(execId);
    let error: string | null = null;
    if (cancelled.exec_session !== null) {
      try {
        const control = this.resolveSessionHost()?.sessionControl?.(cancelled.exec_session);
        if (!control) throw new Error(`No session control for execution session: ${cancelled.exec_session}`);
        await control.stop();
      } catch (stopError) {
        error = errorMessage(stopError);
        this.delegationErrors.set(execId, error);
      }
    }
    const current = memory.getDelegation(execId) ?? cancelled;
    return this.delegationView(memory, current, error);
  }

  // -- Browser UI bridge (PR-6, sole writer) --------------------------------
  // Reached ONLY through `WorkbenchUiContract` (a separate remote contract
  // from the model-side `WorkbenchBridge`): these methods are never
  // exposed to Bot workers or their tools, which is what keeps
  // `conventions.md` user-writable-only. The server stays the sole
  // writer of both databases; the browser never opens a file directly.

  /** The sidebar snapshot: workspaces grouped with their Bots, steward sessions, and recent executions. */
  async workbenchSnapshot(): Promise<WorkbenchSnapshot> {
    const workspaces = this.store.listWorkspaces().map((workspace) => {
      const bots = this.store
        .listBots()
        .filter((bot) => bot.workspaceId === workspace.workspaceId)
        .map((bot) => this.workbenchBotView(bot));
      return {
        workspace,
        bots,
        agentSessions: this.store.listWorkspaceSessions(workspace.workspaceId),
      };
    });
    return { workspaces };
  }

  private workbenchBotView(bot: BotRecord): WorkbenchBotView {
    const { memory } = this.memoryFor(bot.botId);
    const executions = memory
      .listDelegations({ limit: SNAPSHOT_EXECUTIONS_PER_BOT })
      .map((row) => ({
        execId: row.exec_id,
        execSession: row.exec_session,
        role: row.role,
        status: row.status,
        delivered: row.delivered !== 0,
        createdAt: row.created_at,
      }));
    return { bot, session: memory.getBotSession() ?? null, executions };
  }

  /**
   * The session header for one Bot session (reverse-resolved by
   * `sessionId`; a non-Bot session throws, so the header renders
   * nothing there). Context usage comes from the injected host source
   * when present, else the steward's last recorded base; unknown
   * figures stay `null`, never fabricated zeroes.
   */
  async botHeader(sessionId: string): Promise<BotHeaderView> {
    const { bot, memory } = this.memoryForSession(sessionId);
    const session = this.requireBotSession(memory, bot.botId);
    let contextTokens: number | null = null;
    if (this.contextUsage) {
      try {
        contextTokens = (await this.contextUsage(bot)) ?? null;
      } catch {
        contextTokens = null;
      }
    }
    if (contextTokens === null && session.base_tokens > 0) contextTokens = session.base_tokens;
    const usableTokens: number | null = null;
    return {
      botId: bot.botId,
      workspaceId: bot.workspaceId,
      sessionId: bot.sessionId ?? sessionId,
      part: session.part,
      epoch: session.epoch,
      contextTokens,
      usableTokens,
      percent:
        contextTokens !== null && usableTokens !== null && usableTokens > 0
          ? Math.min(100, Math.round((contextTokens / usableTokens) * 100))
          : null,
      pendingRollover: session.pending_rollover != null,
    };
  }

  /**
   * UI rollover request, scoped by the Bot's session: persists
   * `pending_rollover` only. The Bot's worker executes the rollover at
   * its next run-end/idle boundary — never mid-turn, never from here.
   */
  requestBotRolloverForSession(sessionId: string, reason = "manual"): BotSessionRecord {
    const { bot } = this.memoryForSession(sessionId);
    return this.requestBotRollover(bot.botId, reason && reason.trim().length > 0 ? reason : "manual");
  }

  /** The Bot's verbatim conventions text, for the user-only editor. */
  async readConventions(botId: string): Promise<ConventionsView> {
    const { memory } = this.memoryFor(botId);
    return { botId, content: memory.readConventions() };
  }

  /**
   * Save the user's conventions verbatim (UI bridge ONLY — there is
   * deliberately no equivalent on the model-side worker bridge, and no
   * memory/reflection path writes this file). An audit event records
   * the save; the text itself lives only in `conventions.md`.
   */
  async saveConventions(botId: string, content: string): Promise<SaveConventionsResult> {
    if (typeof content !== "string") throw new TypeError("saveConventions requires string content");
    const { bot, memory } = this.memoryFor(botId);
    memory.saveConventions(content);
    const event = memory.append({
      actor: "user",
      kind: "conventions_saved",
      content: `Conventions saved by the user (${content.length} chars)`,
      sessionId: bot.sessionId ?? botId,
      meta: { botId },
    });
    return { botId, content: memory.readConventions(), eventId: event.id };
  }

  /** All three convention layers verbatim, for the user-only editor. */
  async readLayeredConventions(botId: string): Promise<LayeredConventionsView> {
    const { bot, memory } = this.memoryFor(botId);
    const layers = memory.readLayeredConventions();
    return { botId, workspaceId: bot.workspaceId, ...layers };
  }

  /**
   * Save one convention layer verbatim (UI bridge ONLY — like
   * `saveConventions`, there is deliberately no model-side equivalent).
   * The next Bot request re-reads the file, so the save applies from
   * the next request on, including the next step of the same turn.
   */
  async saveLayerConventions(
    botId: string,
    layer: ConventionLayer,
    content: string,
  ): Promise<SaveLayerConventionsResult> {
    if (typeof content !== "string") throw new TypeError("saveLayerConventions requires string content");
    if (layer !== "global" && layer !== "workspace" && layer !== "bot") {
      throw new RangeError(`Unknown conventions layer: ${String(layer)} (expected global, workspace, or bot)`);
    }
    const { bot, memory } = this.memoryFor(botId);
    memory.saveLayerConventions(layer, content);
    const savedContent = memory.readLayeredConventions()[layer];
    const event = memory.append({
      actor: "user",
      kind: "conventions_saved",
      content: `Conventions saved by the user (${layer} layer, ${savedContent.length} chars)`,
      sessionId: bot.sessionId ?? botId,
      scope: layer === "global" ? "global" : layer === "workspace" ? "workspace" : "bot",
      workspaceId: layer === "global" ? null : bot.workspaceId,
      meta: { botId, layer },
    });
    return { botId, workspaceId: bot.workspaceId, layer, content: savedContent, eventId: event.id };
  }

  /** The cognition panel: current text, the newest 5 history versions, and pending checks. */
  async cognitionPanel(botId: string): Promise<CognitionPanelView> {
    const { memory } = this.memoryFor(botId);
    const names = memory.listCognitionHistory().slice(-MAX_HISTORY_SHOWN).reverse();
    return {
      botId,
      current: memory.readCognition(),
      history: names.map((name) => ({ name, content: memory.readCognitionHistoryEntry(name) })),
      pendingChecks: memory.readPendingChecks(),
    };
  }

  /**
   * One-click rollback to a history version (UI bridge only): the
   * replaced current cognition is snapshotted into history first
   * (newest 5 kept), then the target becomes current. No epoch bump:
   * the running epoch sees a delta tail, the next epoch the snapshot.
   * Unknown/traversal names are refused by the files layer.
   */
  async rollbackCognition(botId: string, historyName: string): Promise<CognitionRollbackResult> {
    const { memory } = this.memoryFor(botId);
    memory.rollbackCognition(historyName);
    return { botId, name: historyName, panel: await this.cognitionPanel(botId) };
  }

  /**
   * The "新建工作区 / 新建 Bot" command's server half: register the
   * workspace (reusing it when already registered) and its Bot, then
   * create/bind the Bot's long-lived session exactly once.
   */
  async createWorkspaceBot(
    input: CreateWorkspaceBotInput,
    sessionHost?: SessionHost,
  ): Promise<WorkbenchBotView> {
    if (sessionHost) {
      return this.runWithSessionHost(sessionHost, () => this.createWorkspaceBot(input));
    }
    if (!input || typeof input !== "object" || !input.workspace || !input.bot) {
      throw new TypeError("createWorkspaceBot requires { workspace, bot }");
    }
    const workspaceId = input.workspace.workspaceId;
    const workspaceCreated = this.store.getWorkspace(workspaceId) === undefined;
    let botCreated = false;
    try {
      if (workspaceCreated) {
        this.store.registerWorkspace(input.workspace);
      }
      this.store.registerBot({ ...input.bot, workspaceId });
      botCreated = true;
      const bot = await this.ensureBotSession(input.bot.botId);
      return this.workbenchBotView(bot);
    } catch (error) {
      // Roll back rows created by THIS call before rethrowing, so a
      // retry with the same ids can succeed instead of dying on
      // "Bot already registered" with a permanently unbound Bot.
      if (botCreated || workspaceCreated) {
        this.rollbackCreatedBot(input.bot.botId, workspaceCreated ? workspaceId : null, botCreated);
      }
      throw error;
    }
  }

  /**
   * The UI bridge's session retry, as a sidebar view: create/bind the
   * Bot's session (the same idempotent `ensureBotSession`) and return
   * its refreshed view so the rail can open the newly bound session.
   */
  async ensureBotSessionView(botId: string, sessionHost?: SessionHost): Promise<WorkbenchBotView> {
    const bot = await this.ensureBotSession(botId, sessionHost);
    return this.workbenchBotView(bot);
  }

  /**
   * PR #10: register a Workspace on its own — no Bot required. The
   * Workspace is a first-class entity bound to a local folder and is
   * fully usable (Agent Sessions included) with zero Bots.
   */
  async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord> {
    if (!input || typeof input !== "object") {
      throw new TypeError("createWorkspace requires a workspace input");
    }
    return this.store.registerWorkspace(input);
  }

  /**
   * PR #10: register a Bot bound to an existing Workspace, or create
   * the Workspace alongside it — the decoupled counterpart of
   * `createWorkspaceBot` (which always creates both). Registration
   * rolls back exactly like `createWorkspaceBot` when Bot-session
   * creation fails (an unbound Bot row and a just-created, still
   * Bot-less Workspace are removed; a session that WAS bound is kept
   * for the rail's retry).
   */
  async createBot(input: CreateBotInput, sessionHost?: SessionHost): Promise<WorkbenchBotView> {
    if (sessionHost) {
      return this.runWithSessionHost(sessionHost, () => this.createBot(input));
    }
    if (!input || typeof input !== "object" || !input.bot) {
      throw new TypeError("createBot requires { bot }");
    }
    const workspaceId = input.bot.workspaceId;
    let workspaceCreated = false;
    if (input.workspace != null) {
      if (input.workspace.workspaceId !== workspaceId) {
        throw new TypeError(
          `createBot workspace.id ${input.workspace.workspaceId} does not match bot.workspaceId ${workspaceId}`,
        );
      }
      if (this.store.getWorkspace(workspaceId) === undefined) {
        this.store.registerWorkspace(input.workspace);
        workspaceCreated = true;
      }
    }
    let botCreated = false;
    try {
      this.store.registerBot(input.bot);
      botCreated = true;
      const bot = await this.ensureBotSession(input.bot.botId);
      return this.workbenchBotView(bot);
    } catch (error) {
      if (botCreated || workspaceCreated) {
        this.rollbackCreatedBot(input.bot.botId, workspaceCreated ? workspaceId : null, botCreated);
      }
      throw error;
    }
  }

  /**
   * PR #10: create a first-class Agent Session under a Workspace: a
   * real Pi Roam session on the Workspace's local folder via the same
   * `PartSelf`-scoped `makeWorkspace` host pattern Bot sessions use.
   * Deliberately NOT a Bot session: no auto-compaction disabling, no
   * steward row, no Bot memory opening — the session is a normal
   * coding session in that folder and the Bot-only worker hooks
   * no-op for it (their `resolveBot` probe refuses non-Bot sessions).
   * The host session name is deterministic per record, so a retry
   * after a crash between creation and binding reuses the session
   * instead of orphaning a duplicate; a failed creation removes the
   * still-unbound registry row.
   */
  async createWorkspaceAgentSession(
    input: CreateWorkspaceAgentSessionInput,
    sessionHost?: SessionHost,
  ): Promise<WorkspaceSessionRecord> {
    if (sessionHost) {
      return this.runWithSessionHost(sessionHost, () => this.createWorkspaceAgentSession(input));
    }
    if (!input || typeof input !== "object" || typeof input.workspaceId !== "string") {
      throw new TypeError("createWorkspaceAgentSession requires a workspaceId");
    }
    const workspace = this.store.getWorkspace(input.workspaceId);
    if (!workspace) throw new Error(`Unknown workspace: ${input.workspaceId}`);
    const sessionRecordId =
      input.sessionRecordId != null && String(input.sessionRecordId).trim().length > 0
        ? String(input.sessionRecordId).trim()
        : this.mintWorkspaceSessionRecordId();
    this.store.registerWorkspaceSession({
      sessionRecordId,
      workspaceId: workspace.workspaceId,
      title: input.title ?? null,
    });
    const host = this.resolveSessionHost();
    if (!host) {
      this.removeUnboundWorkspaceSession(sessionRecordId);
      throw new Error(
        `No session host configured; cannot create an Agent Session in workspace: ${workspace.workspaceId}`,
      );
    }
    const name = `workbench-session-${sessionRecordId}`;
    try {
      let sessionId: string | undefined;
      if (host.findSessionByName) {
        // Member call on the session host (`this` = host).
        sessionId = (await host.findSessionByName(name)) || undefined;
      }
      if (sessionId === undefined) {
        const made = await host.makeWorkspace({
          name,
          model: workspace.defaultDevModel,
          location: workspace.dir,
          shared: false,
        });
        sessionId = typeof made?.sessionId === "string" ? made.sessionId : undefined;
      }
      if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
        throw new Error(
          `Session host returned an invalid (empty) session id for Agent Session: ${sessionRecordId}`,
        );
      }
      return this.store.bindWorkspaceSessionId(sessionRecordId, sessionId);
    } catch (error) {
      this.removeUnboundWorkspaceSession(sessionRecordId);
      throw error;
    }
  }

  /**
   * PR #10: a Workspace's sessions for the `显示 Bot 会话` toggle —
   * its user-created Agent Sessions always, and its Bots' delegated
   * Worker Sessions (with source Bot attribution) only when
   * `showBotSessions` is on.
   */
  async listWorkspaceSessions(
    workspaceId: string,
    showBotSessions: boolean,
  ): Promise<WorkspaceSessionListItem[]> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`Unknown workspace: ${workspaceId}`);
    const items: WorkspaceSessionListItem[] = this.store
      .listWorkspaceSessions(workspace.workspaceId)
      .map((record) => ({
        recordId: record.sessionRecordId,
        kind: "agent" as const,
        workspaceId: workspace.workspaceId,
        sessionId: record.sessionId,
        title: record.title ?? record.sessionRecordId,
        status: record.status,
        sourceBotId: null,
        sourceBotName: null,
        execId: null,
        role: null,
        createdAt: record.createdAt,
        handedOffToBotId: record.handedOffToBotId,
      }));
    if (showBotSessions) {
      for (const bot of this.store.listBots().filter((candidate) => candidate.workspaceId === workspace.workspaceId)) {
        const { memory } = this.memoryFor(bot.botId);
        for (const row of memory.listDelegations({ limit: SNAPSHOT_EXECUTIONS_PER_BOT })) {
          items.push({
            recordId: row.exec_id,
            kind: "worker",
            workspaceId: workspace.workspaceId,
            sessionId: row.exec_session,
            title: row.exec_id,
            status: row.status,
            sourceBotId: bot.botId,
            sourceBotName: bot.name,
            execId: row.exec_id,
            role: row.role,
            createdAt: row.created_at,
            handedOffToBotId: null,
          });
        }
      }
    }
    return items;
  }

  /** PR #10: archive a first-class Agent Session (registry status only). */
  async archiveWorkspaceAgentSession(sessionRecordId: string): Promise<WorkspaceSessionRecord> {
    const record = this.store.getWorkspaceSession(sessionRecordId);
    if (!record) throw new Error(`Unknown workspace session: ${sessionRecordId}`);
    return this.store.archiveWorkspaceSession(sessionRecordId);
  }

  /**
   * PR #10: hand an independent Agent Session off to a Bot for
   * follow-up ("交给 Bot 跟进"): ensure the Bot's session, record the
   * handoff on the session row, audit it into the Bot's memory, and
   * notify the Bot conversation through `SessionControl.send`
   * (author = this plugin, `requestId` scoped to the handoff, so a
   * retry after a failed send is placed exactly once). Without a
   * reachable session control the handoff still stands (recorded +
   * audited); a send failure propagates with the record intact.
   */
  async handOffAgentSessionToBot(
    input: HandOffAgentSessionInput,
    sessionHost?: SessionHost,
  ): Promise<HandOffAgentSessionResult> {
    if (sessionHost) {
      return this.runWithSessionHost(sessionHost, () => this.handOffAgentSessionToBot(input));
    }
    if (!input || typeof input !== "object" || typeof input.sessionRecordId !== "string") {
      throw new TypeError("handOffAgentSessionToBot requires a sessionRecordId");
    }
    const record = this.store.getWorkspaceSession(input.sessionRecordId);
    if (!record) throw new Error(`Unknown workspace session: ${input.sessionRecordId}`);
    if (record.status === "archived") {
      throw new Error(`Workspace session is archived: ${input.sessionRecordId}`);
    }
    const workspace = this.store.getWorkspace(record.workspaceId);
    let bot: BotRecord | undefined;
    if (input.botId != null && String(input.botId).trim().length > 0) {
      bot = this.store.getBot(String(input.botId).trim());
      if (!bot) throw new Error(`Unknown bot: ${input.botId}`);
    } else {
      bot = this.store.listBots().find((candidate) => candidate.workspaceId === record.workspaceId);
      if (!bot) {
        throw new Error(
          `No Bot bound to workspace ${record.workspaceId} to hand this Agent Session off to`,
        );
      }
    }
    const boundBot = await this.ensureBotSession(bot.botId);
    const marked = this.store.markWorkspaceSessionHandedOff(record.sessionRecordId, boundBot.botId);
    const { memory } = this.memoryFor(boundBot.botId);
    const title = record.title ?? record.sessionRecordId;
    memory.append({
      actor: "user",
      kind: "agent_session_handoff",
      content:
        `Agent Session handed off to this Bot for follow-up: "${title}" ` +
        `(${record.sessionRecordId}) in workspace folder ${workspace?.dir ?? record.workspaceId}`,
      sessionId: boundBot.sessionId ?? boundBot.botId,
      meta: { botId: boundBot.botId, sessionRecordId: record.sessionRecordId, workspaceId: record.workspaceId },
    });
    const botSessionId = boundBot.sessionId;
    const control =
      botSessionId !== null ? this.resolveSessionHost()?.sessionControl?.(botSessionId) : undefined;
    if (control) {
      await control.send({
        text:
          `Workbench handoff: the user handed you an independent Agent Session to follow up on.\n` +
          `Session: ${title} (${record.sessionRecordId})\n` +
          `Workspace folder: ${workspace?.dir ?? record.workspaceId}\n` +
          `Take over from that session's work and track it as a task.`,
        author: { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" },
        requestId: `handoff:${record.sessionRecordId}:${boundBot.botId}`,
        whenBusy: "followUp",
      });
    }
    return { session: marked, botId: boundBot.botId, botName: boundBot.name };
  }

  /**
   * PR #10: cancel one of a Bot's delegations from the browser UI
   * (the tasks panel), by bot id — the UI-bridge twin of the
   * session-scoped worker-bridge `cancelDelegation`.
   */
  async cancelDelegationForBot(botId: string, execId: string): Promise<DelegationResult> {
    const { bot } = this.memoryFor(botId);
    if (bot.sessionId === null) {
      throw new Error(`Bot has no session to cancel delegations from: ${botId}`);
    }
    return this.cancelDelegation(bot.sessionId, { execId });
  }

  /** A fresh, collision-checked `workspace_sessions` record id (`as-…` slug). */
  private mintWorkspaceSessionRecordId(): string {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = `as-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      if (this.store.getWorkspaceSession(candidate) === undefined) return candidate;
    }
    throw new Error("Could not mint a unique workspace session id");
  }

  /** Rollback helper: remove a session row only while still unbound (no orphan binding). */
  private removeUnboundWorkspaceSession(sessionRecordId: string): void {
    try {
      const current = this.store.getWorkspaceSession(sessionRecordId);
      if (current && current.sessionId === null) {
        this.store.removeWorkspaceSession(sessionRecordId);
      }
    } catch {
      // Best effort: the original creation error is what the caller sees.
    }
  }

  /**
   * Undo a failed `createWorkspaceBot`'s registrations. The newly
   * inserted Bot row is removed only while it is still UNBOUND
   * (`sessionId === null` — session creation never succeeded, so no
   * Pi Roam session is orphaned and a same-id retry starts clean);
   * a Bot whose session WAS bound before a later step failed (e.g.
   * disabling auto-compaction) keeps its row, so the rail's clickable
   * retry can finish initialization against the same bound session
   * instead of creating a duplicate. A Bot row that pre-existed this
   * call is never touched. The workspace row created by this call is
   * removed when no Bots remain bound to it, and freshly created
   * still-empty layer directories are removed best-effort. Rollback
   * failures never mask the original error.
   */
  private rollbackCreatedBot(botId: string, createdWorkspaceId: string | null, botCreated: boolean): void {
    try {
      if (botCreated) {
        const current = this.store.getBot(botId);
        if (current && current.sessionId !== null) return;
        if (current) {
          this.evictBotRuntime(botId);
          this.store.removeBot(botId);
          removeDirIfEmpty(this.store.botDir(botId));
        }
      }
      if (createdWorkspaceId !== null) {
        const remaining = this.store.listBots().filter((bot) => bot.workspaceId === createdWorkspaceId);
        if (remaining.length === 0) {
          this.store.removeWorkspace(createdWorkspaceId);
          removeDirIfEmpty(this.store.workspaceDir(createdWorkspaceId));
        }
      }
    } catch {
      // Best effort: the original creation error is what the caller sees.
    }
  }

  /** Close and forget one Bot's cached in-process memory/steward (rollback path). */
  private evictBotRuntime(botId: string): void {
    const memory = this.memories.get(botId);
    if (memory) {
      try {
        memory.close();
      } catch {
        // already closed
      }
      this.memories.delete(botId);
    }
    this.memoryWorkspaceIds.delete(botId);
    for (const key of [...this.stewards.keys()]) {
      if (key === botId || key.startsWith(`${botId}\0`)) this.stewards.delete(key);
    }
    this.pendingSessions.delete(botId);
  }

  /**
   * One serialized reconciliation sweep (directly callable in tests,
   * run on startup, and driven by `startDelegationReconciler`).
   * Concurrent callers coalesce onto the in-flight sweep, so overlapping
   * ticks can never double-deliver. Per-delegation failures are isolated
   * into the row's outcome `error` and never abort the sweep.
   */
  async reconcileDelegations(): Promise<ReconcileDelegationsResult> {
    if (this.reconcileInFlight) return this.reconcileInFlight;
    const run = this.reconcileDelegationsNow();
    this.reconcileInFlight = run;
    try {
      return await run;
    } finally {
      if (this.reconcileInFlight === run) this.reconcileInFlight = null;
    }
  }

  /** Start the periodic reconciliation timer. Tick failures land on `lastReconcileError`. */
  startDelegationReconciler(intervalMs: number): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(`Invalid delegation reconciler interval: ${intervalMs}`);
    }
    this.stopDelegationReconciler();
    this.delegationTimer = setInterval(() => {
      void this.reconcileDelegations().catch((error: unknown) => {
        this.lastReconcileError = error instanceof Error ? error : new Error(String(error));
      });
    }, intervalMs);
    this.delegationTimer.unref?.();
  }

  stopDelegationReconciler(): void {
    if (this.delegationTimer !== null) {
      clearInterval(this.delegationTimer);
      this.delegationTimer = null;
    }
  }

  private async reconcileDelegationsNow(): Promise<ReconcileDelegationsResult> {
    const outcomes: ReconcileDelegationOutcome[] = [];
    let bots: BotRecord[] = [];
    try {
      bots = this.store.listBots();
    } catch (error) {
      this.lastReconcileError = error instanceof Error ? error : new Error(String(error));
      return { scanned: 0, outcomes };
    }
    for (const bot of bots) {
      let memory: Memory;
      try {
        memory = this.memoryFor(bot.botId).memory;
      } catch {
        continue;
      }
      // Page through EVERY row needing reconciliation (oldest first):
      // a fixed small cap would let old stuck rows starve newer
      // delegations behind them forever.
      const pageSize = 100;
      for (let offset = 0; ; offset += pageSize) {
        let pending: DelegationRecord[];
        try {
          pending = memory.listDelegationsNeedingReconciliation(pageSize, offset);
        } catch {
          pending = [];
        }
        for (const delegation of pending) {
          outcomes.push(await this.reconcileOne(memory, delegation));
        }
        if (pending.length < pageSize) break;
      }
    }
    const firstError = outcomes.find((outcome) => outcome.error !== null);
    this.lastReconcileError = firstError ? new Error(firstError.error ?? "reconciliation error") : null;
    return { scanned: outcomes.length, outcomes };
  }

  private async reconcileOne(memory: Memory, scanned: DelegationRecord): Promise<ReconcileDelegationOutcome> {
    let current: DelegationRecord = memory.getDelegation(scanned.exec_id) ?? scanned;
    const outcome = (action: ReconcileDelegationOutcome["action"], error: string | null): ReconcileDelegationOutcome => ({
      execId: current.exec_id,
      botId: current.bot_id,
      status: current.status,
      action,
      delivered: current.delivered === 1,
      error,
    });
    try {
      if (current.status === "cancelled") {
          this.forgetDelegationTracking(current.exec_id);
          return outcome("unchanged", null);
        }

      let dispatchedThisSweep = false;
      if (current.status === "creating" || (current.status === "running" && current.exec_session === null)) {
        const dispatchError = await this.dispatchDelegation(memory, current);
        current = memory.getDelegation(current.exec_id) ?? current;
        if (current.status === "cancelled") {
          this.forgetDelegationTracking(current.exec_id);
          return outcome("unchanged", null);
        }
        if (dispatchError !== null) return outcome("unchanged", dispatchError);
        if (current.status === "creating") return outcome("unchanged", "dispatch did not reach running");
        dispatchedThisSweep = true;
      }
      // A row dispatched on THIS tick must not be classified in the same
      // sweep: its execution session may not have started processing
      // yet (still idle, no answer), which would falsely fail it and
      // deliver "ended idle without a final answer". The next sweep
      // sees the run as it settles.
      if (dispatchedThisSweep) return outcome("dispatched", null);

      if (current.status === "running") {
        if (current.exec_session === null) return outcome("unchanged", "running delegation has no execution session");
        const control = this.resolveSessionHost()?.sessionControl?.(current.exec_session);
        if (!control) {
          const error = `No session control for execution session: ${current.exec_session}`;
          this.delegationErrors.set(current.exec_id, error);
          return outcome("unchanged", error);
        }
        let answer: SessionControlAnswerResult;
        try {
          answer = await control.answer({ entries: 100 });
        } catch (error) {
          // A thrown answer() is a transient host failure, not a run
          // outcome: leave the row `running` for the next sweep.
          const message = errorMessage(error);
          this.delegationErrors.set(current.exec_id, message);
          return outcome("unchanged", message);
        }
        current = memory.getDelegation(current.exec_id) ?? current;
        if (current.status === "cancelled") {
          this.forgetDelegationTracking(current.exec_id);
          return outcome("unchanged", null);
        }
        if (current.status !== "running") {
          // Raced terminal transition: fall through to delivery below.
          this.forgetDelegationTracking(current.exec_id);
        } else {
          if (delegationAnswerIsWorking(answer)) {
            this.delegationObservedWorking.add(current.exec_id);
            return outcome("unchanged", null);
          }
          // Idle with no matching answer fails only when the session was
          // seen working (a real empty end) or the startup grace since
          // dispatch has elapsed (never started); a merely unstarted
          // session inside its grace stays `running` for the next sweep.
          const idleNoAnswer = this.delegationObservedWorking.has(current.exec_id)
            ? "failed"
            : Date.now() - this.dispatchedAtFor(current) >= this.delegationStartupGraceMs
              ? "startup-timeout"
              : "wait";
          const verdict = this.classifyAnswer(answer, current, idleNoAnswer);
          if (verdict === null) return outcome("unchanged", null);
          const finished = memory.finishDelegation(current.exec_id, {
            status: verdict.status,
            content: verdict.content,
            title: `Delegation ${current.exec_id} ${verdict.status}`,
            summary: conciseDelegationSummary(verdict.content),
          });
          current = finished.delegation;
          if (current.status === "cancelled") {
            this.forgetDelegationTracking(current.exec_id);
            return outcome("unchanged", null);
          }
          this.forgetDelegationTracking(current.exec_id);
          if (finished.applied) this.delegationErrors.delete(current.exec_id);
          // Fall through to exactly-once delivery of the terminal summary.
        }
      }

      if (
        (current.status === "done" || current.status === "failed" || current.status === "stopped") &&
        current.delivered !== 1
      ) {
        const deliveryError = await this.deliverDelegationSummary(memory, current);
        current = memory.getDelegation(current.exec_id) ?? current;
        if (current.status === "cancelled") {
          this.forgetDelegationTracking(current.exec_id);
          return outcome("unchanged", null);
        }
        if (deliveryError !== null) return outcome("unchanged", deliveryError);
        return outcome("delivered", null);
      }
      return outcome("unchanged", null);
    } catch (error) {
      const message = errorMessage(error);
      this.delegationErrors.set(current.exec_id, message);
      try {
        current = memory.getDelegation(current.exec_id) ?? current;
      } catch {
        // Keep the last known row for the outcome.
      }
      return outcome("unchanged", message);
    }
  }

  /**
   * Classify a `SessionControl.answer` result for a running delegation:
   * `null` while still working/busy (or while an unstarted idle session
   * is inside its startup grace, `idleNoAnswer: "wait"`); otherwise the
   * terminal status and result content. Failed vs stopped comes from
   * the summary run kind (`run`/`state` failed/stopped/aborted); idle
   * with a brief-matching final answer is done; idle with no valid
   * answer is failed only once the caller allows it (observed working,
   * or startup grace elapsed — the session is preserved either way).
   */
  private classifyAnswer(
    answer: SessionControlAnswerResult,
    delegation: DelegationRecord,
    idleNoAnswer: "wait" | "failed" | "startup-timeout",
  ): { status: DelegationTerminalStatus; content: string } | null {
    const state = String(answer?.state ?? "").toLowerCase();
    const run = String(answer?.run ?? "").toLowerCase();
    const reason = String(answer?.reason ?? "").toLowerCase();
    if (delegationAnswerIsWorking(answer)) {
      return null;
    }
    const match = matchingDelegationAnswer(answer?.answers ?? [], delegation);
    const execLabel = delegation.exec_session ?? "unknown session";
    if (run === "stopped" || run === "aborted" || state === "stopped" || state === "aborted" || reason === "aborted") {
      return {
        status: "stopped",
        content: match
          ? match.text
          : `Execution session ${execLabel} was stopped before a final answer.${answer?.reason ? ` Reason: ${answer.reason}` : ""}`,
      };
    }
    if (run === "failed" || run === "error" || run === "errored" || state === "failed" || state === "error") {
      return {
        status: "failed",
        content: match
          ? match.text
          : `Execution session ${execLabel} failed.${answer?.reason ? ` Reason: ${answer.reason}` : ""}`,
      };
    }
    if (match) return { status: "done", content: match.text };
    if (idleNoAnswer === "wait") return null;
    return {
      status: "failed",
      content:
        idleNoAnswer === "startup-timeout"
          ? `Execution session ${execLabel} never started within the startup grace window and produced no final answer to the brief.${answer?.reason ? ` Reason: ${answer.reason}` : ""}`
          : `Execution session ${execLabel} ended idle without a final answer to the brief.${answer?.reason ? ` Reason: ${answer.reason}` : ""}`,
    };
  }

  /** Drop in-memory startup tracking for a delegation (terminal, cancelled, or closed). */
  private forgetDelegationTracking(execId: string): void {
    this.delegationObservedWorking.delete(execId);
    this.delegationDispatchedAt.delete(execId);
  }

  /** When this process dispatched the brief, else the persisted creation time (restart fallback). */
  private dispatchedAtFor(delegation: DelegationRecord): number {
    return this.delegationDispatchedAt.get(delegation.exec_id) ?? delegation.created_at;
  }

  /**
   * Create (when needed) the execution session and dispatch the brief
   * with `requestId = exec_id`. Returns the failure message, or `null`
   * on success / cancel-race. Failures leave the row `creating` (with
   * `exec_session` persisted when creation already succeeded) so the
   * next sweep resumes with the SAME idempotency key — no duplicate
   * session, no duplicate send.
   */
  /**
   * Serialized dispatch per `exec_id`: `delegateToAgent` and a
   * concurrent reconciliation sweep must never race into two
   * `makeWorkspace` calls for one delegation. The second caller
   * awaits the single in-flight dispatch and shares its outcome.
   */
  private async dispatchDelegation(memory: Memory, delegation: DelegationRecord): Promise<string | null> {
    const inFlight = this.dispatchInFlight.get(delegation.exec_id);
    if (inFlight) return inFlight;
    const run = this.runDispatchDelegation(memory, delegation);
    this.dispatchInFlight.set(delegation.exec_id, run);
    try {
      return await run;
    } finally {
      if (this.dispatchInFlight.get(delegation.exec_id) === run) {
        this.dispatchInFlight.delete(delegation.exec_id);
      }
    }
  }

  /** Stop a just-created session whose delegation was cancelled mid-make (best effort). */
  private async stopSessionQuietly(sessionId: string): Promise<void> {
    try {
      await this.resolveSessionHost()?.sessionControl?.(sessionId)?.stop();
    } catch {
      // Best effort: the row is already locked cancelled either way.
    }
  }

  private async runDispatchDelegation(memory: Memory, delegation: DelegationRecord): Promise<string | null> {
    let current = delegation;
    try {
      if (current.status === "cancelled" || current.status === "done" || current.status === "failed" || current.status === "stopped") {
        return null;
      }
      if (current.exec_session === null) {
        const sessionHost = this.resolveSessionHost();
        if (!sessionHost) {
          throw new Error("No session host configured; cannot create an execution session");
        }
        const bot = this.store.getBot(current.bot_id);
        const workspace = this.store.getWorkspace(current.workspace_id);
        if (!workspace) throw new Error(`Unknown workspace: ${current.workspace_id}`);
        // Deterministic execution-session name: after a crash between
        // `makeWorkspace` succeeding and `exec_session` persisting, the
        // next dispatch finds and reuses that session by name instead
        // of creating a duplicate orphan.
        const execName = `workbench-exec-${current.exec_id}`;
        let execSession: string | undefined;
        if (sessionHost.findSessionByName) {
          // Member call on the session host (`this` = sessionHost):
          // never detach `findSessionByName` into a bare variable.
          execSession = (await sessionHost.findSessionByName(execName)) || undefined;
        }
        if (execSession === undefined) {
          const model = this.resolvedModelForDelegation(memory, current, bot, workspace);
          const made = await sessionHost.makeWorkspace({
            name: execName,
            model,
            location: workspace.dir,
            shared: false,
          });
          const madeSessionId: unknown = made?.sessionId;
          if (typeof madeSessionId !== "string" || madeSessionId.trim().length === 0) {
            throw new Error(`Session host returned an invalid (empty) session id for delegation: ${current.exec_id}`);
          }
          execSession = madeSessionId;
        }
        // Cancelled while the session was being made/found: stop the
        // new session immediately and never send the brief or bind it.
        const fresh = memory.getDelegation(current.exec_id) ?? current;
        if (fresh.status === "cancelled") {
          await this.stopSessionQuietly(execSession);
          return null;
        }
        current = memory.setDelegationExecSession(current.exec_id, execSession);
        if (current.status === "cancelled") {
          await this.stopSessionQuietly(execSession);
          return null;
        }
        if (current.exec_session === null) return null;
      }
      const control = this.resolveSessionHost()?.sessionControl?.(current.exec_session);
      if (!control) throw new Error(`No session control for execution session: ${current.exec_session}`);
      const briefEvent = memory.getEvent(current.brief_event);
      if (!briefEvent) throw new Error(`Missing brief event [#e${current.brief_event}] for delegation: ${current.exec_id}`);
      await control.send({
        text: briefEvent.content,
        author: workbenchSessionAuthor(),
        requestId: current.exec_id,
        whenBusy: "followUp",
      });
      if (current.status === "running") {
        // Already running (a row recovered mid-dispatch): the retried
        // send above is the idempotent re-dispatch, nothing to transition.
        this.delegationDispatchedAt.set(current.exec_id, Date.now());
        this.delegationErrors.delete(current.exec_id);
        return null;
      }
      const transitioned = memory.transitionDelegation(current.exec_id, { to: "running" });
      if (!transitioned) {
        // Cancelled (or raced terminal) while dispatching: never leave
        // the just-dispatched work running against a cancelled row.
        await control.stop().catch(() => undefined);
        return null;
      }
      this.delegationDispatchedAt.set(current.exec_id, Date.now());
      this.delegationErrors.delete(current.exec_id);
      return null;
    } catch (error) {
      const message = errorMessage(error);
      this.delegationErrors.set(delegation.exec_id, message);
      return message;
    }
  }

  /**
   * Deliver the concise terminal summary (anchor + execution-session
   * reference, never raw logs) to the Bot's session with
   * `requestId = "result:" + exec_id`, flipping `delivered` only after
   * the send succeeds. Returns the failure message (row stays
   * `delivered = 0` for the next sweep) or `null`.
   */
  private async deliverDelegationSummary(memory: Memory, delegation: DelegationRecord): Promise<string | null> {
    try {
      if (delegation.status === "cancelled" || delegation.delivered === 1) return null;
      this.ensureDelegationEpisode(memory, delegation);
      const control = this.resolveSessionHost()?.sessionControl?.(delegation.bot_session);
      if (!control) throw new Error(`No session control for bot session: ${delegation.bot_session}`);
      await control.send({
        text: this.deliveryText(memory, delegation),
        author: workbenchSessionAuthor(),
        requestId: `result:${delegation.exec_id}`,
        whenBusy: "followUp",
      });
      memory.markDelegationDelivered(delegation.exec_id);
      this.delegationErrors.delete(delegation.exec_id);
      return null;
    } catch (error) {
      const message = errorMessage(error);
      this.delegationErrors.set(delegation.exec_id, message);
      return message;
    }
  }

  /** Ensure the `agent_run` episode exists for a terminal row (finish normally writes it atomically). */
  private ensureDelegationEpisode(memory: Memory, delegation: DelegationRecord): void {
    if (delegation.result_event == null) return;
    if (delegation.status !== "done" && delegation.status !== "failed" && delegation.status !== "stopped") return;
    const resultEvent = memory.getEvent(delegation.result_event);
    // The terminal branch of finishDelegation returns the existing episode
    // or creates the missing one (manual transitions bypass atomic finish).
    memory.finishDelegation(delegation.exec_id, {
      status: delegation.status,
      content: resultEvent?.content ?? delegation.status,
      title: `Delegation ${delegation.exec_id} ${delegation.status}`,
      summary: conciseDelegationSummary(resultEvent?.content ?? delegation.status),
    });
  }

  private deliveryText(memory: Memory, delegation: DelegationRecord): string {
    const resultContent = delegation.result_event != null ? memory.getEvent(delegation.result_event)?.content : undefined;
    const concise = resultContent ? conciseDelegationSummary(resultContent) : "";
    const anchor = delegation.result_event != null ? `Result [#e${delegation.result_event}]. ` : "";
    const sessionRef = delegation.exec_session ?? "none";
    const core = concise.length > 0 ? `${concise} ` : "";
    return `Delegation ${delegation.exec_id} ${delegation.status} (${delegation.role}, workspace ${delegation.workspace_id}). ${core}${anchor}Exec session: ${sessionRef}`;
  }

  private defaultDelegationModel(
    bot: BotRecord,
    workspace: { defaultDevModel: string | null; defaultReviewModel: string | null },
    role: DelegationRole,
  ): string | null {
    if (role === "dev" && workspace.defaultDevModel) return workspace.defaultDevModel;
    if (role === "review" && workspace.defaultReviewModel) return workspace.defaultReviewModel;
    return bot.mainModel ?? null;
  }

  /** The model resolved at dispatch: the brief event's recorded choice wins (exact recovery), else current defaults. */
  private resolvedModelForDelegation(
    memory: Memory,
    delegation: DelegationRecord,
    bot: BotRecord | undefined,
    workspace: { defaultDevModel: string | null; defaultReviewModel: string | null },
  ): string | null {
    const briefEvent = memory.getEvent(delegation.brief_event);
    if (briefEvent) {
      try {
        const meta = JSON.parse(briefEvent.meta_json) as { model?: unknown };
        if (typeof meta.model === "string" && meta.model.trim().length > 0) return meta.model.trim();
        if (meta.model === null) return null;
      } catch {
        // Fall through to current registry defaults.
      }
    }
    if (!bot) return null;
    return this.defaultDelegationModel(bot, workspace, delegation.role);
  }

  private delegationView(
    memory: Memory,
    delegation: DelegationRecord,
    errorOverride?: string | null,
  ): DelegationView {
    const resultContent = delegation.result_event != null ? memory.getEvent(delegation.result_event)?.content : undefined;
    let summary: string;
    if (resultContent) {
      summary = conciseDelegationSummary(resultContent);
    } else if (delegation.status === "creating") {
      summary = `Delegation ${delegation.exec_id} is being created (brief [#e${delegation.brief_event}]).`;
    } else if (delegation.status === "running") {
      summary = `Delegation ${delegation.exec_id} is running in exec session ${delegation.exec_session ?? "unknown"} (brief [#e${delegation.brief_event}]).`;
    } else if (delegation.status === "cancelled") {
      summary = `Delegation ${delegation.exec_id} was cancelled (brief [#e${delegation.brief_event}]).`;
    } else {
      summary = `Delegation ${delegation.exec_id} ${delegation.status}.`;
    }
    return {
      execId: delegation.exec_id,
      botId: delegation.bot_id,
      botSession: delegation.bot_session,
      workspaceId: delegation.workspace_id,
      execSession: delegation.exec_session,
      role: delegation.role,
      status: delegation.status,
      briefEvent: delegation.brief_event,
      resultEvent: delegation.result_event,
      briefAnchor: `[#e${delegation.brief_event}]`,
      resultAnchor: delegation.result_event != null ? `[#e${delegation.result_event}]` : null,
      requestId: delegation.request_id,
      delivered: delegation.delivered === 1,
      dispatchedPart: delegation.dispatched_part,
      createdAt: delegation.created_at,
      endedAt: delegation.ended_at,
      summary,
      error: errorOverride !== undefined ? errorOverride : (this.delegationErrors.get(delegation.exec_id) ?? null),
    };
  }

  // -- internals -------------------------------------------------------------

  private async createBotSession(bot: BotRecord): Promise<BotRecord> {
    const sessionHost = this.resolveSessionHost();
    if (!sessionHost) {
      throw new Error(`No session host configured; cannot create a session for bot: ${bot.botId}`);
    }
    const workspace = this.store.getWorkspace(bot.workspaceId);
    if (!workspace) throw new Error(`Unknown workspace: ${bot.workspaceId}`);
    const made = await sessionHost.makeWorkspace({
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
    const sessionHost = this.resolveSessionHost();
    const agent = sessionHost?.sessionAgent?.(sessionId);
    if (!agent) return false;
    const conversation = sessionHost?.primaryConversationKey?.(sessionId);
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
    if (memory && this.memoryWorkspaceIds.get(botId) !== bot.workspaceId) {
      // Rebound to another workspace: the cached Memory (and its
      // steward) still points at the old layer/visibility scope.
      this.evictBotRuntime(botId);
      memory = undefined;
    }
    if (!memory) {
      memory = openMemory({
        botId,
        workspaceId: bot.workspaceId,
        root: this.store.dataDir,
        // Live identity over the registry: name/profile/workspace edits
        // are re-read on every render, so they apply on the next request.
        identity: () => this.identityFor(botId),
      });
      this.memories.set(botId, memory);
      this.memoryWorkspaceIds.set(botId, bot.workspaceId);
    }
    memory.ensureBotSession({ sessionId: bot.sessionId ?? botId });
    return { bot, memory };
  }

  /** Fresh identity for rendering, read from the registry on every call. */
  private identityFor(botId: string): BotIdentityInfo | undefined {
    const bot = this.store.getBot(botId);
    if (!bot) return undefined;
    const workspace = this.store.getWorkspace(bot.workspaceId);
    return {
      botId: bot.botId,
      name: bot.name,
      profile: bot.role,
      workspaceId: bot.workspaceId,
      ...(workspace ? { workspaceName: workspace.name, workspaceDir: workspace.dir } : {}),
    };
  }

  /**
   * Shared name/profile update behind both profile doors (the worker
   * tool `update_bot_profile` and the UI editor). Touches ONLY the
   * registry name and `role` (profile) columns — conventions files
   * are never read or written here. Returns the updated record.
   */
  private applyBotProfile(botId: string, input: BotProfileInput): BotRecord {
    if (!input || typeof input !== "object") throw new TypeError("updateBotProfile requires an input object");
    const hasName = input.name != null;
    const hasProfile = input.profile != null;
    if (!hasName && !hasProfile) {
      throw new TypeError("updateBotProfile requires a name and/or profile");
    }
    if (hasName && typeof input.name !== "string") throw new TypeError("updateBotProfile name must be a string");
    if (hasProfile && typeof input.profile !== "string") throw new TypeError("updateBotProfile profile must be a string");
    return this.store.updateBot(botId, {
      ...(hasName ? { name: input.name as string } : {}),
      ...(hasProfile ? { role: input.profile as string } : {}),
    });
  }

  /** `update_bot_profile` (worker bridge, session-scoped): own name/profile only, never conventions. */
  async updateBotProfile(sessionId: string, input: BotProfileInput): Promise<BotProfileView> {
    const { bot, memory } = this.memoryForSession(sessionId);
    const updated = this.applyBotProfile(bot.botId, input ?? {});
    memory.append({
      actor: "bot",
      kind: "bot_profile_updated",
      content: `Bot profile updated (${updated.name})`,
      sessionId: bot.sessionId ?? sessionId,
      meta: { botId: bot.botId, name: updated.name },
    });
    return {
      botId: updated.botId,
      name: updated.name,
      profile: updated.role,
      workspaceId: updated.workspaceId,
    };
  }

  /** UI profile edit (UI bridge only): name and/or profile for a Bot, by id. */
  async updateBotProfileForBot(botId: string, input: BotProfileInput): Promise<BotRecord> {
    const { bot, memory } = this.memoryFor(botId);
    const updated = this.applyBotProfile(bot.botId, input ?? {});
    memory.append({
      actor: "user",
      kind: "bot_profile_updated",
      content: `Bot profile updated by the user (${updated.name})`,
      sessionId: bot.sessionId ?? botId,
      meta: { botId: bot.botId, name: updated.name },
    });
    return updated;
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
/** Options for a bridge/UI implementation built for one Served instance. */
export interface BridgeImplementationOptions {
  /**
   * The dispatching instance's own per-instance session host, built
   * from ITS `PartSelf`: every RPC of this implementation runs with
   * it as the call's host, so `createWorkspaceBot`/delegation/etc.
   * use this instance's live handles even though the underlying
   * server object is shared across instances.
   */
  sessionHost?: SessionHost | undefined;
}

/** Run one RPC under the instance host when the server object supports it (stubs just run directly). */
function callWithInstanceHost<T>(
  target: object,
  sessionHost: SessionHost | undefined,
  run: () => Promise<T> | T,
): Promise<T> {
  const candidate = target as { runWithSessionHost?: (host: SessionHost, run: () => Promise<unknown>) => Promise<unknown> };
  if (sessionHost && typeof candidate.runWithSessionHost === "function") {
    // Member call on the server (`this` = server): never detach it.
    return candidate.runWithSessionHost(sessionHost, async () => run()) as Promise<T>;
  }
  return Promise.resolve().then(run);
}

export function workbenchBridgeImplementation(
  bridge: WorkbenchBridge,
  options: BridgeImplementationOptions = {},
): Record<string, (args: WorkbenchBridgeCallArgs, context: object) => Promise<unknown>> {
  const withHost = <T>(run: () => Promise<T> | T): Promise<T> =>
    callWithInstanceHost(bridge, options.sessionHost, run);
  return {
    resolveBot: async (args) => withHost(() => bridge.resolveBot(args.sessionId)),
    botSession: async (args) => withHost(() => bridge.botSession(args.sessionId)),
    renderContext: async (args) => withHost(() => bridge.renderContext(args.sessionId)),
    memoryTool: async (args) =>
      withHost(() =>
        bridge.memoryTool(
          args.sessionId,
          args.tool as MemoryToolName,
          args.input as MemoryToolInput,
        ),
      ),
    evaluateSteward: async (args) =>
      withHost(() => bridge.evaluateSteward(args.sessionId, args.input as StewardInput)),
    claimStewardOperation: async (args) =>
      withHost(() =>
        bridge.claimStewardOperation(
          args.sessionId,
          args.input as StewardOperationClaimInput,
        ),
      ),
    markStewardOperationExecuted: async (args) =>
      withHost(() =>
        bridge.markStewardOperationExecuted(
          args.sessionId,
          args.input as MarkStewardOperationExecutedInput,
        ),
      ),
    releaseStewardOperation: async (args) =>
      withHost(() =>
        bridge.releaseStewardOperation(
          args.sessionId,
          args.input as ReleaseStewardOperationInput,
        ),
      ),
    completeCompaction: async (args) =>
      withHost(() => bridge.completeCompaction(args.sessionId, args.input as CompleteCompactionInput)),
    completeRollover: async (args) =>
      withHost(() => bridge.completeRollover(args.sessionId, args.input as CompleteRolloverInput)),
    delegateToAgent: async (args) =>
      withHost(() => bridge.delegateToAgent(args.sessionId, args.input as DelegateToAgentInput)),
    checkDelegation: async (args) =>
      withHost(() => bridge.checkDelegation(args.sessionId, (args.input ?? {}) as CheckDelegationInput)),
    cancelDelegation: async (args) =>
      withHost(() => bridge.cancelDelegation(args.sessionId, args.input as CancelDelegationInput)),
    updateBotProfile: async (args) =>
      withHost(() => bridge.updateBotProfile(args.sessionId, (args.input ?? {}) as BotProfileInput)),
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

/**
 * The server surface behind the browser UI contract. `WorkbenchServer`
 * satisfies it structurally; the one naming adaptation is rollover:
 * the UI method is session-scoped (`requestBotRollover(sessionId)`),
 * the server's own record-by-bot method keeps its PR-4 name/signature.
 */
export interface WorkbenchUiServer {
  workbenchSnapshot(): Promise<WorkbenchSnapshot>;
  botHeader(sessionId: string): Promise<BotHeaderView>;
  requestBotRolloverForSession(sessionId: string, reason?: string): BotSessionRecord;
  readConventions(botId: string): Promise<ConventionsView>;
  saveConventions(botId: string, content: string): Promise<SaveConventionsResult>;
  readLayeredConventions(botId: string): Promise<LayeredConventionsView>;
  saveLayerConventions(
    botId: string,
    layer: ConventionLayer,
    content: string,
  ): Promise<SaveLayerConventionsResult>;
  updateBotProfileForBot(botId: string, input: BotProfileInput): Promise<BotRecord>;
  cognitionPanel(botId: string): Promise<CognitionPanelView>;
  rollbackCognition(botId: string, historyName: string): Promise<CognitionRollbackResult>;
  createWorkspaceBot(input: CreateWorkspaceBotInput): Promise<WorkbenchBotView>;
  ensureBotSessionView(botId: string): Promise<WorkbenchBotView>;
  createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord>;
  createBot(input: CreateBotInput): Promise<WorkbenchBotView>;
  createWorkspaceAgentSession(input: CreateWorkspaceAgentSessionInput): Promise<WorkspaceSessionRecord>;
  listWorkspaceSessions(workspaceId: string, showBotSessions: boolean): Promise<WorkspaceSessionListItem[]>;
  archiveWorkspaceAgentSession(sessionRecordId: string): Promise<WorkspaceSessionRecord>;
  handOffAgentSessionToBot(input: HandOffAgentSessionInput): Promise<HandOffAgentSessionResult>;
  cancelDelegationForBot(botId: string, execId: string): Promise<DelegationResult>;
}

/** The UI bridge implementation served on `WorkbenchUiContract`, dispatching wire args to the server. */
export function workbenchUiImplementation(
  server: WorkbenchUiServer,
  options: BridgeImplementationOptions = {},
): Record<WorkbenchUiMethodName, (args: Record<string, unknown>, context: object) => Promise<unknown>> {
  const withHost = <T>(run: () => Promise<T> | T): Promise<T> =>
    callWithInstanceHost(server, options.sessionHost, run);
  return {
    workbenchSnapshot: async () => withHost(() => server.workbenchSnapshot()),
    botHeader: async (args) => withHost(() => server.botHeader(args.sessionId as string)),
    requestBotRollover: async (args) =>
      withHost(() =>
        server.requestBotRolloverForSession(
          args.sessionId as string,
          typeof args.reason === "string" && args.reason.length > 0 ? args.reason : "manual",
        ),
      ),
    readConventions: async (args) => withHost(() => server.readConventions(args.botId as string)),
    saveConventions: async (args) =>
      withHost(() => server.saveConventions(args.botId as string, args.content as string)),
    cognitionPanel: async (args) => withHost(() => server.cognitionPanel(args.botId as string)),
    rollbackCognition: async (args) =>
      withHost(() => server.rollbackCognition(args.botId as string, args.historyName as string)),
    createWorkspaceBot: async (args) =>
      withHost(() => server.createWorkspaceBot(args.input as CreateWorkspaceBotInput)),
    ensureBotSession: async (args) => withHost(() => server.ensureBotSessionView(args.botId as string)),
    createWorkspace: async (args) => withHost(() => server.createWorkspace(args.input as CreateWorkspaceInput)),
    createBot: async (args) => withHost(() => server.createBot(args.input as CreateBotInput)),
    createWorkspaceAgentSession: async (args) =>
      withHost(() => server.createWorkspaceAgentSession(args.input as CreateWorkspaceAgentSessionInput)),
    listWorkspaceSessions: async (args) =>
      withHost(() =>
        server.listWorkspaceSessions(args.workspaceId as string, args.showBotSessions === true),
      ),
    archiveWorkspaceAgentSession: async (args) =>
      withHost(() => server.archiveWorkspaceAgentSession(args.sessionRecordId as string)),
    handOffAgentSessionToBot: async (args) =>
      withHost(() => server.handOffAgentSessionToBot(args.input as HandOffAgentSessionInput)),
    cancelDelegation: async (args) =>
      withHost(() => server.cancelDelegationForBot(args.botId as string, args.execId as string)),
    readLayeredConventions: async (args) =>
      withHost(() => server.readLayeredConventions(args.botId as string)),
    saveLayerConventions: async (args) =>
      withHost(() =>
        server.saveLayerConventions(
          args.botId as string,
          args.layer as ConventionLayer,
          args.content as string,
        ),
      ),
    updateBotProfile: async (args) =>
      withHost(() =>
        server.updateBotProfileForBot(args.botId as string, {
          ...(typeof args.name === "string" ? { name: args.name } : {}),
          ...(typeof args.profile === "string" ? { profile: args.profile } : {}),
        }),
      ),
  };
}

/** Serve the UI bridge contract on this server host (browser UI only; never the worker bridge). */
export function serveWorkbenchUi(host: FacetHost, server: WorkbenchUiServer): void {
  host.serve(WorkbenchUiContract, () => workbenchUiImplementation(server));
}

/**
 * The server facet (one per Pi): builds the server and serves its
 * bridges — the worker bridge always, and the browser UI bridge when
 * the built server exposes the UI surface (the production
 * `WorkbenchServer` always does; bare test stubs may not).
 */
export function createServerFacet(
  makeServer: () => WorkbenchBridge = () => new WorkbenchServer(),
): Facet {
  return defineFacet((host, _self) => {
    const bridge = makeServer();
    serveWorkbenchBridge(host, bridge);
    const candidate = bridge as Partial<WorkbenchUiServer>;
    if (typeof candidate.workbenchSnapshot === "function") {
      serveWorkbenchUi(host, candidate as WorkbenchUiServer);
    }
  });
}

/** Knobs for the production server facet (data directory + reconciler cadence only). */
export interface DefaultServerFacetOptions {
  dataDir?: string;
  /** Reconciler interval; defaults to `DEFAULT_DELEGATION_RECONCILE_INTERVAL_MS`. */
  delegationReconcileIntervalMs?: number;
  /**
   * Per-instance host builder (tests): given one Served instance's
   * `PartSelf`, return the session host bound to THAT instance's
   * handles. Production uses `sessionHostForPartSelf`; a host built
   * for one instance must never be reused for another (released
   * handles throw "pi.things.things: released").
   */
  sessionHostForSelf?: ((self: PartSelf | undefined) => SessionHost | undefined) | undefined;
}

/** Locate the `PartSelf` among served-factory args (params, principal, [admitted,] self). */
export function partSelfFromFactoryArgs(args: readonly unknown[]): PartSelf | undefined {
  return args.find(
    (candidate): candidate is PartSelf =>
      candidate !== null &&
      typeof candidate === "object" &&
      typeof (candidate as PartSelf).registry === "function" &&
      typeof (candidate as PartSelf).get === "function",
  );
}

/**
 * Build the real Pi Roam `SessionHost` for ONE Served instance from
 * its factory-window `PartSelf`. Real chord: `self.get` is valid
 * ONLY inside the served factory, so capture the Things reference
 * and the ThisDevice `OneThing` reference NOW and hand them to the
 * adapter as plain references; the `ServerRuntime` registry HANDLE
 * is kept and its `.value` read lazily at call time (matching Pi
 * Roam's own `self.registry(ServerRuntime)` pattern): the value may
 * be unpopulated during factory setup and may change on reload.
 * The returned host is bound to THIS instance's lifetime — callers
 * must build a fresh one per Served instance (the default facet
 * does), never cache it on a shared singleton.
 */
export function sessionHostForPartSelf(self: PartSelf | undefined): SessionHost | undefined {
  if (self === undefined || piRoamServerPeer === null || piRoamSessionsPeer === null) {
    return undefined;
  }
  let things: ReturnType<PartSelf["get"]> | undefined;
  try {
    things = self.get(piRoamServerPeer.Things, {});
  } catch {
    things = undefined;
  }
  let runtimeHandle: { readonly value: PiRoamServerRuntimeValue | undefined } | undefined;
  try {
    runtimeHandle = self.registry<PiRoamServerRuntimeValue>(ServerRuntimeToken);
  } catch {
    runtimeHandle = undefined;
  }
  // Factory-window ThisDevice capture: a direct `OneThing` handle as
  // a fallback for local-machine resolution. Captured alongside
  // `Things` because `self.get` is factory-only; the adapter still
  // invokes every method on it as a member call.
  let thisDeviceOneThing: unknown;
  const oneThingContract = piRoamServerPeer.OneThing;
  if (oneThingContract !== undefined) {
    const thisDeviceName = (piRoamEnvironmentsPeer?.ThisDevice as { name?: unknown } | undefined)?.name;
    const thisDeviceKindName =
      typeof thisDeviceName === "string" && thisDeviceName.length > 0
        ? thisDeviceName
        : "pi.environments.this-device";
    try {
      thisDeviceOneThing = self.get(oneThingContract, { kind: thisDeviceKindName });
    } catch {
      thisDeviceOneThing = undefined;
    }
  }
  const handle = runtimeHandle;
  return createPiRoamSessionHost({
    self,
    ...(things !== undefined ? { things } : {}),
    ...(handle !== undefined ? { getServerRuntime: () => handle.value } : {}),
    ...(thisDeviceOneThing !== undefined ? { thisDeviceOneThing } : {}),
  });
}

/**
 * A directly-constructed production server for ONE `PartSelf`'s
 * lifetime: a real Pi Roam `SessionHost` (`sessionHostForPartSelf`)
 * over the given self, plus the always-on delegation reconciler
 * timer. Headlessly (no peer modules, or no self), it degrades to a
 * hostless server whose delegations stay `creating` with a recorded
 * error instead of throwing at startup.
 *
 * WARNING: the built host captures handles bound to `self`'s Served
 * instance. Direct callers own that lifetime; the default FACET must
 * never cache this server across instances (see
 * `createDefaultServerFacet` — the shared server there holds no
 * captured host at all and each instance brings its own).
 */
export function buildProductionWorkbenchServer(
  self: PartSelf | undefined,
  options: DefaultServerFacetOptions = {},
): WorkbenchServer {
  const sessionHost = sessionHostForPartSelf(self);
  return new WorkbenchServer({
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    ...(sessionHost !== undefined ? { sessionHost } : {}),
    delegationReconcileIntervalMs:
      options.delegationReconcileIntervalMs ?? DEFAULT_DELEGATION_RECONCILE_INTERVAL_MS,
  });
}

/**
 * The default (production) server facet. The `WorkbenchServer`
 * singleton is built ONCE holding only pure Node/SQLite state (the
 * store, in-memory delegation tracking, the reconciler timer —
 * NO chord handles). Every Served instance (bridge or UI, mounted
 * and unmounted freely by `useHeld`) builds its OWN session host
 * from its factory `PartSelf` (`sessionHostForPartSelf`), registers
 * it as an active host, and dispatches its RPCs under it — so when
 * instance #1 unmounts and chord releases its handles, instance
 * #2's calls use instance #2's live handles and never see
 * "pi.things.things: released". Background work (the reconciler
 * timer, outside any RPC) resolves the newest still-alive
 * registered host, pruning released ones.
 */
export function createDefaultServerFacet(options: DefaultServerFacetOptions = {}): Facet {
  return defineFacet((host, _self) => {
    let server: WorkbenchServer | undefined;
    /** Per-instance hosts of currently (or formerly) mounted Served instances, newest last. */
    const activeHosts = new Set<SessionHost>();
    const pickActiveHost = (): SessionHost | undefined => {
      const newestFirst = [...activeHosts].reverse();
      for (const candidate of newestFirst) {
        if (sessionHostIsAlive(candidate)) return candidate;
        activeHosts.delete(candidate);
      }
      return undefined;
    };
    const ensureServer = (instanceHost: SessionHost | undefined): WorkbenchServer => {
      if (!server) {
        // No captured chord handles here: the host supplier reads the
        // facet's alive-instance set at call time, so the shared
        // server works whichever instance is currently mounted.
        server = new WorkbenchServer({
          ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
          sessionHost: pickActiveHost,
          delegationReconcileIntervalMs:
            options.delegationReconcileIntervalMs ?? DEFAULT_DELEGATION_RECONCILE_INTERVAL_MS,
        });
      }
      if (instanceHost) {
        activeHosts.add(instanceHost);
        server.registerSessionHost(instanceHost);
      }
      return server;
    };
    // Remote factory args are (params, principal, self) — or (params,
    // principal, admitted, self) for admitted contracts — so locate
    // the PartSelf among them instead of assuming a position, build
    // THIS instance's host from it, and serve its RPCs under it.
    const forInstance = (...args: unknown[]): { server: WorkbenchServer; sessionHost: SessionHost | undefined } => {
      const self = partSelfFromFactoryArgs(args);
      const sessionHost = (options.sessionHostForSelf ?? sessionHostForPartSelf)(self);
      return { server: ensureServer(sessionHost), sessionHost };
    };
    host.serve(WorkbenchBridgeContract, (...args: unknown[]) => {
      const { server: ours, sessionHost } = forInstance(...args);
      return workbenchBridgeImplementation(ours, { sessionHost });
    });
    host.serve(WorkbenchUiContract, (...args: unknown[]) => {
      const { server: ours, sessionHost } = forInstance(...args);
      return workbenchUiImplementation(ours, { sessionHost });
    });
  });
}

export default createDefaultServerFacet();
