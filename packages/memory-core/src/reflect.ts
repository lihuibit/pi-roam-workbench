import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  createEpisode,
  getEvent,
  mapEpisode,
  mapEvent,
  type EpisodeKind,
  type EpisodeRecord,
  type EventRecord,
} from "./events.ts";
import {
  DEFAULT_COGNITION_TOKEN_BUDGET,
  truncateToBudget,
  validateAnchors,
  type AnchorValidation,
  type CognitionRewriteResult,
  type ConventionLayer,
  type MemoryFiles,
  type PendingCheck,
  type PendingCheckStatus,
} from "./files.ts";
import { buildConventionsBlock } from "./render.ts";
import {
  detectConversationLanguage,
  hasConversationLanguageSignal,
  type ConversationLanguage,
} from "./segment.ts";

/**
 * Idle reflection engine (Memory RFC section 6).
 *
 * Reads only the incremental delta after the persisted reflection
 * watermark, passes the user-owned conventions text (read-only) plus the
 * current cognition to the injected model caller, and commits a full
 * cognition rewrite through MemoryFiles (atomic rename, history capped
 * at 5, token budget enforced). Suspected conflicts go only to
 * pending_checks.json; proposed episode summaries become L1 rows marked
 * source='reflection' so they never retrigger reflection, and the
 * episode watermark only ever advances to episodes actually read.
 * Anchor validation (existence + visibility to this bot) runs before any
 * write, and a per-bot in-process lock serializes concurrent passes.
 */

export const REFLECTION_EPISODE_SOURCE = "reflection";

/** Reason recorded when no reflection model is available (status `skipped`). */
export const REFLECTION_NO_MODEL_REASON =
  "No reflection model available: configure reflectModel or inject a reflection model caller";

/** Lifecycle states surfaced by the reflection-status UI (PR-12). */
export type ReflectionStatus = "idle" | "running" | "succeeded" | "skipped" | "failed";

export interface ReflectionState {
  bot_id: string;
  last_event_id: number;
  last_episode_id: number;
  updated_at: string;
  /** Last recorded reflection lifecycle state (`idle` until the first pass). */
  status: ReflectionStatus;
  /** Human-readable detail for the current status (failure/skipped reason). */
  reason: string;
  /** ISO time of the last reflection attempt that reached a model/skip decision. */
  last_run_at: string;
}

export interface ReflectionModelInput {
  botId: string;
  workspaceId: string | null;
  /** User-owned text, supplied read-only for context. */
  conventions: string;
  currentCognition: string;
  events: EventRecord[];
  /** The `bookmark` subset of `events` (hard-rule bookmarks become proposals). */
  bookmarks: EventRecord[];
  episodes: EpisodeRecord[];
  lastEventId: number;
  lastEpisodeId: number;
  cognitionTokenBudget: number;
}

export interface ReflectionPendingCheckInput {
  id?: string | undefined;
  /**
   * `proposal`: a hard-rule bookmark becomes a suggested convention
   * awaiting user confirmation (needs `suggestedText`). `conflict`
   * (default): an existing convention is suspected outdated.
   */
  type?: "proposal" | "conflict" | undefined;
  /** Proposal only: layer suggested to the user (validated here; never auto-written). */
  suggestedLayer?: ConventionLayer | string | null | undefined;
  /** Proposal only: the suggested convention wording (user's original words). */
  suggestedText?: string | null | undefined;
  conventionEventId?: number | null | undefined;
  /** Existing convention wording (conflicts) or the proposal wording fallback. */
  conventionExcerpt?: string | undefined;
  /** Why this needs the user; proposals get a default when omitted. */
  suspicion?: string | undefined;
  evidenceEventIds?: number[] | undefined;
  status?: string | undefined;
  createdAt?: string | undefined;
}

export interface ReflectionEpisodeInput {
  kind?: EpisodeKind | string | undefined;
  title: string;
  summary: string;
  sessionId?: string | null | undefined;
  startEventId?: number | null | undefined;
  endEventId?: number | null | undefined;
}

export interface ReflectionModelOutput {
  cognition: string;
  pendingChecks?: ReflectionPendingCheckInput[] | undefined;
  episodes?: ReflectionEpisodeInput[] | undefined;
}

/**
 * What a reflection model caller returns. `null`/`undefined` is the
 * explicit "no model available" signal (PR-12): the pass records
 * status `skipped`, never advances the cursor, and never throws.
 */
export type ReflectionModelResult = string | ReflectionModelOutput | null | undefined;

export type ReflectionModelCaller = (
  input: ReflectionModelInput,
) => Promise<ReflectionModelResult> | ReflectionModelResult;

export interface RunReflectionOptions {
  modelCaller?: ReflectionModelCaller | undefined;
  maxEvents?: number | undefined;
  maxEpisodes?: number | undefined;
  cognitionTokenBudget?: number | undefined;
  now?: (() => string) | string | undefined;
}

export interface ReflectionEngineOptions {
  db: DatabaseSync;
  files: MemoryFiles;
  botId: string;
  workspaceId?: string | null | undefined;
  modelCaller?: ReflectionModelCaller | undefined;
  maxEvents?: number | undefined;
  maxEpisodes?: number | undefined;
  cognitionTokenBudget?: number | undefined;
  now?: (() => string) | string | undefined;
}

export interface ReflectionResult {
  status: "updated" | "noop" | "skipped";
  reason: string;
  /** True when cognition.md was actually rewritten. */
  changed: boolean;
  modelCalled: boolean;
  eventsProcessed: number;
  episodesProcessed: number;
  fromEventId: number;
  lastEventId: number;
  fromEpisodeId: number;
  lastEpisodeId: number;
  cognition: string;
  truncated: boolean;
  rewrite: CognitionRewriteResult | null;
  anchorValidation: AnchorValidation | null;
  pendingChecks: PendingCheck[];
  episodesCreated: EpisodeRecord[];
}

export interface AdvanceReflectionWatermarkInput {
  lastEventId?: number | undefined;
  lastEpisodeId?: number | undefined;
  updatedAt?: string | undefined;
  /** Lifecycle state recorded alongside the move (default `succeeded`). */
  status?: ReflectionStatus | undefined;
  reason?: string | undefined;
}

const REFLECTION_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "running",
  "succeeded",
  "skipped",
  "failed",
]);

function mapReflectionStatus(value: unknown): ReflectionStatus {
  return typeof value === "string" && REFLECTION_STATUSES.has(value)
    ? (value as ReflectionStatus)
    : "idle";
}

/** Persisted reflection cursor for a bot (defaults to 0/0 when never run). */
export function getReflectionState(db: DatabaseSync, botId: string): ReflectionState {
  requireBotId(botId);
  const row = db.prepare("SELECT * FROM reflection_state WHERE bot_id = ?").get(botId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    return {
      bot_id: botId,
      last_event_id: 0,
      last_episode_id: 0,
      updated_at: "",
      status: "idle",
      reason: "",
      last_run_at: "",
    };
  }
  const asNum = (v: unknown): number => (typeof v === "bigint" ? Number(v) : Number(v ?? 0));
  return {
    bot_id: String(row.bot_id),
    last_event_id: asNum(row.last_event_id),
    last_episode_id: asNum(row.last_episode_id),
    updated_at: typeof row.updated_at === "string" ? row.updated_at : "",
    status: mapReflectionStatus(row.status),
    reason: typeof row.reason === "string" ? row.reason : "",
    last_run_at: typeof row.last_run_at === "string" ? row.last_run_at : "",
  };
}

/**
 * Record a reflection lifecycle transition (running/skipped/failed)
 * WITHOUT touching the cursor: the watermark only ever moves inside
 * `advanceReflectionWatermark` after a successful commit. Creates
 * the state row (cursor 0/0) when the Bot has never reflected.
 */
export function recordReflectionStatus(
  db: DatabaseSync,
  botId: string,
  input: { status: ReflectionStatus; reason?: string | undefined; now?: string | undefined },
): ReflectionState {
  requireBotId(botId);
  if (!REFLECTION_STATUSES.has(input.status)) {
    throw new RangeError(`Invalid reflection status: ${input.status}`);
  }
  const stamp = input.now ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO reflection_state (bot_id, last_event_id, last_episode_id, updated_at, status, reason, last_run_at)
     VALUES (?, 0, 0, ?, ?, ?, ?)
     ON CONFLICT (bot_id) DO UPDATE SET
       updated_at = excluded.updated_at,
       status = excluded.status,
       reason = excluded.reason,
       last_run_at = excluded.last_run_at`,
  ).run(botId, stamp, input.status, input.reason ?? "", stamp);
  return getReflectionState(db, botId);
}

/** What a reflection pass would consume right now (post-cursor counts for the status UI). */
export interface ReflectionPendingCounts {
  events: number;
  bookmarks: number;
  episodes: number;
}

/** Counts of visible events/bookmarks/episodes newer than the cursor. */
export function getReflectionPendingCounts(
  db: DatabaseSync,
  botId: string,
  workspaceId?: string | null | undefined,
): ReflectionPendingCounts {
  requireBotId(botId);
  const state = getReflectionState(db, botId);
  const parts = ["scope = 'global'"];
  const params: string[] = [];
  if (workspaceId) {
    parts.push("(scope = 'workspace' AND workspace_id = ?)");
    params.push(workspaceId);
  }
  parts.push("(scope = 'bot' AND bot_id = ?)");
  params.push(botId);
  const visSql = `(${parts.join(" OR ")})`;
  const countOf = (sql: string, ...args: Array<string | number>): number => {
    const row = db.prepare(sql).get(...args) as Record<string, unknown> | undefined;
    const value = row?.n;
    return typeof value === "bigint" ? Number(value) : Number(value ?? 0);
  };
  return {
    events: countOf(
      `SELECT COUNT(*) AS n FROM events WHERE id > ? AND ${visSql}`,
      state.last_event_id,
      ...params,
    ),
    bookmarks: countOf(
      `SELECT COUNT(*) AS n FROM events WHERE id > ? AND kind = 'bookmark' AND ${visSql}`,
      state.last_event_id,
      ...params,
    ),
    episodes: countOf(
      `SELECT COUNT(*) AS n FROM episodes
       WHERE id > ? AND ${visSql} AND (source IS NULL OR source <> ?)`,
      state.last_episode_id,
      ...params,
      REFLECTION_EPISODE_SOURCE,
    ),
  };
}

/** Persist the reflection watermark; omitted ids keep their previous value. */
export function advanceReflectionWatermark(
  db: DatabaseSync,
  botId: string,
  input: AdvanceReflectionWatermarkInput = {},
): ReflectionState {
  requireBotId(botId);
  const current = getReflectionState(db, botId);
  const lastEventId = Math.floor(input.lastEventId ?? current.last_event_id);
  const lastEpisodeId = Math.floor(input.lastEpisodeId ?? current.last_episode_id);
  if (!Number.isFinite(lastEventId) || lastEventId < 0) {
    throw new RangeError(`Invalid lastEventId: ${lastEventId}`);
  }
  if (!Number.isFinite(lastEpisodeId) || lastEpisodeId < 0) {
    throw new RangeError(`Invalid lastEpisodeId: ${lastEpisodeId}`);
  }
  const stamp = input.updatedAt ?? new Date().toISOString();
  const status = input.status ?? "succeeded";
  if (!REFLECTION_STATUSES.has(status)) {
    throw new RangeError(`Invalid reflection status: ${status}`);
  }
  db.prepare(
    `INSERT INTO reflection_state (bot_id, last_event_id, last_episode_id, updated_at, status, reason, last_run_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (bot_id) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       last_episode_id = excluded.last_episode_id,
       updated_at = excluded.updated_at,
       status = excluded.status,
       reason = excluded.reason,
       last_run_at = excluded.last_run_at`,
  ).run(botId, lastEventId, lastEpisodeId, stamp, status, input.reason ?? "", stamp);
  return getReflectionState(db, botId);
}

function requireBotId(botId: string): string {
  if (typeof botId !== "string" || botId.trim().length === 0) {
    throw new TypeError("botId must be a non-empty string");
  }
  return botId;
}

function resolvePositiveInt(value: number | undefined, fallback: number, label: string): number {
  if (value == null) return fallback;
  if (!Number.isFinite(value) || value < 1) throw new RangeError(`Invalid ${label}: ${value}`);
  return Math.floor(value);
}

// Per-bot in-process mutex: concurrent reflect() calls for the same bot
// run one at a time, so cognition.md and the watermark cannot race.
const reflectionLocks = new Map<string, Promise<void>>();

async function withReflectionLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = reflectionLocks.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  reflectionLocks.set(key, chained);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (reflectionLocks.get(key) === chained) reflectionLocks.delete(key);
  }
}

export class ReflectionEngine {
  private readonly db: DatabaseSync;
  private readonly files: MemoryFiles;
  private readonly botId: string;
  private readonly workspaceId: string | null;
  private readonly defaults: RunReflectionOptions;

  constructor(options: ReflectionEngineOptions) {
    this.db = options.db;
    this.files = options.files;
    this.botId = requireBotId(options.botId);
    this.workspaceId = options.workspaceId ?? null;
    this.defaults = {
      ...(options.modelCaller ? { modelCaller: options.modelCaller } : {}),
      ...(options.maxEvents != null ? { maxEvents: options.maxEvents } : {}),
      ...(options.maxEpisodes != null ? { maxEpisodes: options.maxEpisodes } : {}),
      ...(options.cognitionTokenBudget != null
        ? { cognitionTokenBudget: options.cognitionTokenBudget }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    };
  }

  /** Run one reflection pass, serialized per bot (see withReflectionLock). */
  async reflect(options: RunReflectionOptions = {}): Promise<ReflectionResult> {
    return withReflectionLock(this.botId, () => this.runOnce(options));
  }

  private visibleEvent(id: number): EventRecord | undefined {
    const event = getEvent(this.db, id);
    if (!event) return undefined;
    if (event.scope === "global") return event;
    if (event.scope === "workspace") {
      return this.workspaceId != null && event.workspace_id === this.workspaceId ? event : undefined;
    }
    return event.bot_id === this.botId ? event : undefined;
  }

  private async runOnce(options: RunReflectionOptions): Promise<ReflectionResult> {
    const modelCaller = options.modelCaller ?? this.defaults.modelCaller;
    const budget = resolvePositiveInt(
      options.cognitionTokenBudget ?? this.defaults.cognitionTokenBudget,
      DEFAULT_COGNITION_TOKEN_BUDGET,
      "cognitionTokenBudget",
    );
    const maxEvents = resolvePositiveInt(
      options.maxEvents ?? this.defaults.maxEvents,
      500,
      "maxEvents",
    );
    const maxEpisodes = resolvePositiveInt(
      options.maxEpisodes ?? this.defaults.maxEpisodes,
      200,
      "maxEpisodes",
    );
    const nowOption = options.now ?? this.defaults.now;
    const nowIso = (): string =>
      typeof nowOption === "function"
        ? nowOption()
        : typeof nowOption === "string"
          ? nowOption
          : new Date().toISOString();

    const state = getReflectionState(this.db, this.botId);
    const currentCognition = this.files.readCognition();
    const visParts = ["scope = 'global'"];
    const visParams: string[] = [];
    if (this.workspaceId) {
      visParts.push("(scope = 'workspace' AND workspace_id = ?)");
      visParams.push(this.workspaceId);
    }
    visParts.push("(scope = 'bot' AND bot_id = ?)");
    visParams.push(this.botId);
    const visSql = `(${visParts.join(" OR ")})`;

    const deltaEvents = (
      this.db
        .prepare(`SELECT * FROM events WHERE id > ? AND ${visSql} ORDER BY id ASC LIMIT ?`)
        .all(state.last_event_id, ...visParams, maxEvents) as Array<Record<string, unknown>>
    ).map(mapEvent);

    // Reflection-generated episodes are excluded from future deltas via
    // their source marker; the watermark below only advances to the last
    // episode actually read here, so a truncated read (LIMIT) can never
    // skip unread episodes between the watermark and a newly inserted one.
    const deltaEpisodes = (
      this.db
        .prepare(
          `SELECT * FROM episodes
           WHERE id > ? AND ${visSql} AND (source IS NULL OR source <> ?)
           ORDER BY id ASC LIMIT ?`,
        )
        .all(state.last_episode_id, ...visParams, REFLECTION_EPISODE_SOURCE, maxEpisodes) as Array<
        Record<string, unknown>
      >
    ).map(mapEpisode);

    const base = {
      eventsProcessed: deltaEvents.length,
      episodesProcessed: deltaEpisodes.length,
      fromEventId: state.last_event_id,
      fromEpisodeId: state.last_episode_id,
    };

    if (deltaEvents.length === 0 && deltaEpisodes.length === 0) {
      return {
        ...base,
        status: "noop",
        reason: "No new events or episodes since the reflection watermark",
        changed: false,
        modelCalled: false,
        lastEventId: state.last_event_id,
        lastEpisodeId: state.last_episode_id,
        cognition: currentCognition,
        truncated: false,
        rewrite: null,
        anchorValidation: null,
        pendingChecks: [],
        episodesCreated: [],
      };
    }

    const skippedResult = (): ReflectionResult => ({
      ...base,
      status: "skipped",
      reason: REFLECTION_NO_MODEL_REASON,
      changed: false,
      modelCalled: false,
      lastEventId: state.last_event_id,
      lastEpisodeId: state.last_episode_id,
      cognition: currentCognition,
      truncated: false,
      rewrite: null,
      anchorValidation: null,
      pendingChecks: [],
      episodesCreated: [],
    });

    // No model configured (or the host reports none available): a
    // clean `skipped`, never a crash, and the cursor stays put.
    if (!modelCaller) {
      this.safeRecordStatus("skipped", REFLECTION_NO_MODEL_REASON, nowIso);
      return skippedResult();
    }

    this.safeRecordStatus("running", "Reflection in progress", nowIso);
    let raw: string | ReflectionModelOutput;
    try {
      const called = await modelCaller({
        botId: this.botId,
        workspaceId: this.workspaceId,
        conventions: buildConventionsBlock(this.files.readLayeredConventions()),
        currentCognition,
        events: deltaEvents,
        bookmarks: deltaEvents.filter((event) => event.kind === "bookmark"),
        episodes: deltaEpisodes,
        lastEventId: state.last_event_id,
        lastEpisodeId: state.last_episode_id,
        cognitionTokenBudget: budget,
      });
      if (called == null) {
        this.safeRecordStatus("skipped", REFLECTION_NO_MODEL_REASON, nowIso);
        return skippedResult();
      }
      raw = called;
    } catch (error) {
      this.safeRecordStatus(
        "failed",
        error instanceof Error ? error.message : String(error),
        nowIso,
      );
      throw error;
    }

    try {
      return this.commitReflection({
        raw,
        budget,
        nowIso,
        state,
        base,
        currentCognition,
        deltaEvents,
        deltaEpisodes,
      });
    } catch (error) {
      this.safeRecordStatus(
        "failed",
        error instanceof Error ? error.message : String(error),
        nowIso,
      );
      throw error;
    }
  }

  /** Record a lifecycle transition; a status-write failure never masks the real outcome. */
  private safeRecordStatus(status: ReflectionStatus, reason: string, nowIso: () => string): void {
    try {
      recordReflectionStatus(this.db, this.botId, { status, reason, now: nowIso() });
    } catch {
      // The cursor/result of the pass itself is the source of truth.
    }
  }

  private commitReflection(args: {
    raw: string | ReflectionModelOutput;
    budget: number;
    nowIso: () => string;
    state: ReflectionState;
    base: {
      eventsProcessed: number;
      episodesProcessed: number;
      fromEventId: number;
      fromEpisodeId: number;
    };
    currentCognition: string;
    deltaEvents: EventRecord[];
    deltaEpisodes: EpisodeRecord[];
  }): ReflectionResult {
    const { raw, budget, nowIso, state, base, currentCognition, deltaEvents, deltaEpisodes } = args;
    const cognitionRaw = typeof raw === "string" ? raw : raw.cognition;
    if (typeof cognitionRaw !== "string" || cognitionRaw.trim().length === 0) {
      throw new Error("Reflection model returned empty cognition; refusing to commit");
    }
    if (cognitionRaw.trimStart().startsWith("{")) {
      throw new Error(
        "Reflection model returned a JSON payload instead of Markdown cognition; refusing to commit",
      );
    }
    const budgeted = truncateToBudget(cognitionRaw, budget);
    const anchorValidation = validateAnchors(this.db, budgeted.content, {
      botId: this.botId,
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
    });
    if (anchorValidation.dangling.length > 0) {
      throw new Error(
        `Reflection produced dangling anchors: ${anchorValidation.dangling
          .map((id) => `[#e${id}]`)
          .join(" ")}`,
      );
    }

    // PR #18 §4: deterministic proposal suspicion follows the
    // conversation language (delta user/bookmark texts, cognition as
    // fallback); model-supplied suspicion is never post-translated.
    const deltaTexts = deltaEvents
      .filter((event) => event.actor === "user" || event.kind === "bookmark")
      .map((event) => event.content);
    const language: ConversationLanguage = hasConversationLanguageSignal(deltaTexts)
      ? detectConversationLanguage(deltaTexts)
      : detectConversationLanguage([currentCognition]);
    const pending = this.preparePendingChecks(
      typeof raw === "string" ? [] : (raw.pendingChecks ?? []),
      nowIso(),
      language,
    );
    const episodeSpecs = this.prepareEpisodeSpecs(
      typeof raw === "string" ? [] : (raw.episodes ?? []),
      deltaEvents,
    );

    // Commit phase: episodes, then pending checks, then the cognition
    // rewrite, and only then the watermark. Any earlier failure leaves
    // the watermark untouched so the delta is reflected again (episode
    // and pending dedupe make that retry safe).
    const episodesCreated: EpisodeRecord[] = [];
    for (const spec of episodeSpecs) {
      episodesCreated.push(createEpisode(this.db, spec));
    }
    const addedPending = this.files.appendPendingChecks(pending);

    let rewrite: CognitionRewriteResult | null = null;
    if (budgeted.content !== currentCognition) {
      rewrite = this.files.rewriteCognition(budgeted.content, budget);
    }

    const advanced = advanceReflectionWatermark(this.db, this.botId, {
      lastEventId:
        deltaEvents.length > 0
          ? (deltaEvents[deltaEvents.length - 1]?.id ?? state.last_event_id)
          : state.last_event_id,
      lastEpisodeId:
        deltaEpisodes.length > 0
          ? (deltaEpisodes[deltaEpisodes.length - 1]?.id ?? state.last_episode_id)
          : state.last_episode_id,
      updatedAt: nowIso(),
      status: "succeeded",
      reason: "Reflection succeeded",
    });

    const updatedSomething = rewrite != null || addedPending.length > 0 || episodesCreated.length > 0;
    return {
      ...base,
      status: updatedSomething ? "updated" : "noop",
      reason: rewrite
        ? "Rewrote cognition.md from the incremental delta"
        : "Model returned the current cognition unchanged",
      changed: rewrite != null,
      modelCalled: true,
      lastEventId: advanced.last_event_id,
      lastEpisodeId: advanced.last_episode_id,
      cognition: rewrite?.content ?? budgeted.content,
      truncated: budgeted.truncated,
      rewrite,
      anchorValidation,
      pendingChecks: addedPending,
      episodesCreated,
    };
  }

  private preparePendingChecks(
    inputs: ReflectionPendingCheckInput[],
    stamp: string,
    language: ConversationLanguage = "en",
  ): PendingCheck[] {
    const existing = this.files.readPendingChecks();
    const usedIds = new Set(existing.map((check) => check.id));
    const prepared: PendingCheck[] = [];
    for (const item of inputs) {
      // PR-12: a proposal carries its suggested wording in
      // `suggestedText` (falling back to the excerpt); a conflict
      // carries the existing convention's excerpt. Proposals get a
      // default suspicion so a bare hard-rule bookmark still lands.
      const suggestedText = (item.suggestedText ?? "").trim();
      const isProposal = item.type === "proposal" || suggestedText.length > 0;
      const excerpt = (isProposal && suggestedText.length > 0
        ? suggestedText
        : (item.conventionExcerpt ?? "").trim());
      const suspicion =
        (item.suspicion ?? "").trim() ||
        (isProposal
          ? language === "zh"
            ? "硬规矩书签，建议写入约定，等待用户确认。"
            : "Hard-rule bookmark proposed as a convention; awaiting user confirmation."
          : "");
      if (excerpt.length === 0 || suspicion.length === 0) continue;
      const suggestedLayer: ConventionLayer | null = isProposal
        ? item.suggestedLayer === "global" ||
          item.suggestedLayer === "workspace" ||
          item.suggestedLayer === "bot"
          ? item.suggestedLayer
          : "bot"
        : null;
      // Evidence must exist and be visible to this bot.
      const evidenceEventIds: number[] = [];
      const seenEvidence = new Set<number>();
      for (const candidate of item.evidenceEventIds ?? []) {
        if (!Number.isFinite(candidate)) continue;
        const id = Math.floor(candidate);
        if (id <= 0 || seenEvidence.has(id) || !this.visibleEvent(id)) continue;
        seenEvidence.add(id);
        evidenceEventIds.push(id);
      }
      let conventionEventId: number | null = null;
      if (item.conventionEventId != null && Number.isFinite(item.conventionEventId)) {
        const id = Math.floor(item.conventionEventId);
        if (id > 0 && this.visibleEvent(id)) conventionEventId = id;
      }
      let id = (item.id ?? "").trim();
      if (id.length === 0 || usedIds.has(id)) {
        do {
          id = `pc_${randomUUID().slice(0, 12)}`;
        } while (usedIds.has(id));
      }
      usedIds.add(id);
      const status: PendingCheckStatus =
        item.status === "confirmed" || item.status === "dismissed" ? item.status : "open";
      prepared.push({
        id,
        // Scope is clamped to this bot (QA3): model-supplied scopes are
        // never trusted, so a check can never become globally visible.
        // A proposal's *suggested* layer is data for the user's
        // approval dialog only — nothing is written to any layer here.
        scope: "bot",
        type: isProposal ? "proposal" : "conflict",
        suggestedLayer,
        suggestedText: isProposal ? excerpt : null,
        conventionEventId,
        conventionExcerpt: excerpt,
        suspicion,
        evidenceEventIds,
        status,
        createdAt: item.createdAt ?? stamp,
      });
    }
    return prepared;
  }

  private prepareEpisodeSpecs(
    inputs: ReflectionEpisodeInput[],
    deltaEvents: EventRecord[],
  ): Array<Parameters<typeof createEpisode>[1]> {
    const specs: Array<Parameters<typeof createEpisode>[1]> = [];
    const defaultStart = deltaEvents[0]?.id ?? null;
    const defaultEnd = deltaEvents[deltaEvents.length - 1]?.id ?? null;
    for (const item of inputs) {
      const title = (item.title ?? "").trim();
      const summary = (item.summary ?? "").trim();
      if (title.length === 0 || summary.length === 0) {
        throw new Error("Reflection episode requires a non-empty title and summary");
      }
      const startEventId = item.startEventId ?? defaultStart;
      const endEventId = item.endEventId ?? defaultEnd;
      if (
        startEventId == null ||
        endEventId == null ||
        !Number.isFinite(startEventId) ||
        !Number.isFinite(endEventId) ||
        startEventId > endEventId ||
        !this.visibleEvent(Math.floor(startEventId)) ||
        !this.visibleEvent(Math.floor(endEventId))
      ) {
        throw new Error(
          `Reflection episode "${title}" has an invalid event range (${String(startEventId)}-${String(endEventId)})`,
        );
      }
      const kind: EpisodeKind =
        item.kind === "agent_run" || item.kind === "chat_segment" ? item.kind : "chat_segment";
      const start = Math.floor(startEventId);
      const end = Math.floor(endEventId);
      const duplicate = this.db
        .prepare(
          `SELECT id FROM episodes
           WHERE scope = 'bot' AND workspace_id IS ? AND bot_id = ?
             AND kind = ? AND title = ? AND summary = ?
             AND start_event_id = ? AND end_event_id = ?
           LIMIT 1`,
        )
        .get(this.workspaceId, this.botId, kind, title, summary, start, end);
      if (duplicate) continue;
      specs.push({
        // Scope is clamped to this bot (QA3), never model-elevated.
        scope: "bot",
        workspaceId: this.workspaceId,
        botId: this.botId,
        sessionId: item.sessionId ?? null,
        kind,
        title,
        summary,
        startEventId: start,
        endEventId: end,
        source: REFLECTION_EPISODE_SOURCE,
      });
    }
    return specs;
  }
}

/** Run one idle reflection pass with explicit dependencies. */
export async function runReflection(
  deps: ReflectionEngineOptions,
  options: RunReflectionOptions = {},
): Promise<ReflectionResult> {
  return new ReflectionEngine(deps).reflect(options);
}
