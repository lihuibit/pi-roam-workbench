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
  type MemoryFiles,
  type PendingCheck,
  type PendingCheckStatus,
} from "./files.ts";
import { buildConventionsBlock } from "./render.ts";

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

export interface ReflectionState {
  bot_id: string;
  last_event_id: number;
  last_episode_id: number;
  updated_at: string;
}

export interface ReflectionModelInput {
  botId: string;
  workspaceId: string | null;
  /** User-owned text, supplied read-only for context. */
  conventions: string;
  currentCognition: string;
  events: EventRecord[];
  episodes: EpisodeRecord[];
  lastEventId: number;
  lastEpisodeId: number;
  cognitionTokenBudget: number;
}

export interface ReflectionPendingCheckInput {
  id?: string | undefined;
  conventionEventId?: number | null | undefined;
  conventionExcerpt: string;
  suspicion: string;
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

export type ReflectionModelResult = string | ReflectionModelOutput;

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
  status: "updated" | "noop";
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
}

/** Persisted reflection cursor for a bot (defaults to 0/0 when never run). */
export function getReflectionState(db: DatabaseSync, botId: string): ReflectionState {
  requireBotId(botId);
  const row = db.prepare("SELECT * FROM reflection_state WHERE bot_id = ?").get(botId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return { bot_id: botId, last_event_id: 0, last_episode_id: 0, updated_at: "" };
  const asNum = (v: unknown): number => (typeof v === "bigint" ? Number(v) : Number(v ?? 0));
  return {
    bot_id: String(row.bot_id),
    last_event_id: asNum(row.last_event_id),
    last_episode_id: asNum(row.last_episode_id),
    updated_at: typeof row.updated_at === "string" ? row.updated_at : "",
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
  db.prepare(
    `INSERT INTO reflection_state (bot_id, last_event_id, last_episode_id, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (bot_id) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       last_episode_id = excluded.last_episode_id,
       updated_at = excluded.updated_at`,
  ).run(botId, lastEventId, lastEpisodeId, input.updatedAt ?? new Date().toISOString());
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

    if (!modelCaller) {
      throw new TypeError(
        "Reflection requires an injected model caller (modelCaller); memory-core ships no model SDK",
      );
    }

    const raw = await modelCaller({
      botId: this.botId,
      workspaceId: this.workspaceId,
      conventions: buildConventionsBlock(this.files.readLayeredConventions()),
      currentCognition,
      events: deltaEvents,
      episodes: deltaEpisodes,
      lastEventId: state.last_event_id,
      lastEpisodeId: state.last_episode_id,
      cognitionTokenBudget: budget,
    });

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

    const pending = this.preparePendingChecks(typeof raw === "string" ? [] : (raw.pendingChecks ?? []), nowIso());
    const episodeSpecs = this.prepareEpisodeSpecs(typeof raw === "string" ? [] : (raw.episodes ?? []), deltaEvents);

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

  private preparePendingChecks(inputs: ReflectionPendingCheckInput[], stamp: string): PendingCheck[] {
    const existing = this.files.readPendingChecks();
    const usedIds = new Set(existing.map((check) => check.id));
    const prepared: PendingCheck[] = [];
    for (const item of inputs) {
      const excerpt = (item.conventionExcerpt ?? "").trim();
      const suspicion = (item.suspicion ?? "").trim();
      if (excerpt.length === 0 || suspicion.length === 0) continue;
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
        scope: "bot",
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
