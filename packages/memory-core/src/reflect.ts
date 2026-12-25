import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  createEpisode,
  eventExists,
  type EpisodeKind,
  type EpisodeRecord,
  type EventRecord,
  type MemoryScope,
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

/**
 * Idle reflection engine (Memory RFC section 6).
 *
 * Reads only the incremental delta after the persisted reflection
 * watermark, passes the user-owned conventions text plus the current
 * cognition to an injected model caller, and commits a full cognition
 * rewrite through MemoryFiles (atomic rename, history capped at 5,
 * token budget enforced). Suspected conflicts are recorded as pending
 * checks; proposed episode summaries become L1 rows. The watermark only
 * advances after every write above has succeeded, and anchor validation
 * runs before any write, so a bad model response changes nothing.
 */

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
  scope?: MemoryScope | string | undefined;
  conventionEventId?: number | null | undefined;
  conventionExcerpt?: string | undefined;
  excerpt?: string | undefined;
  suspicion?: string | undefined;
  reason?: string | undefined;
  evidenceEventIds?: number[] | undefined;
  evidence?: number[] | undefined;
  eventIds?: number[] | undefined;
  status?: string | undefined;
  createdAt?: string | undefined;
}

export interface ReflectionEpisodeInput {
  kind?: EpisodeKind | string | undefined;
  title?: string | undefined;
  summary?: string | undefined;
  scope?: MemoryScope | string | undefined;
  sessionId?: string | null | undefined;
  startEventId?: number | null | undefined;
  endEventId?: number | null | undefined;
  start_event_id?: number | null | undefined;
  end_event_id?: number | null | undefined;
}

export interface ReflectionModelOutput {
  cognition?: string | undefined;
  cognitionMarkdown?: string | undefined;
  content?: string | undefined;
  rewrittenCognition?: string | undefined;
  pendingChecks?: ReflectionPendingCheckInput[] | undefined;
  pending_checks?: ReflectionPendingCheckInput[] | undefined;
  conflicts?: ReflectionPendingCheckInput[] | undefined;
  uncertainties?: ReflectionPendingCheckInput[] | undefined;
  episodes?: ReflectionEpisodeInput[] | undefined;
  newEpisodes?: ReflectionEpisodeInput[] | undefined;
}

export type ReflectionModelResult = string | ReflectionModelOutput;

export type ReflectionModelCaller = (
  input: ReflectionModelInput,
) => Promise<ReflectionModelResult> | ReflectionModelResult;

/** Alias for ReflectionModelCaller. */
export type ReflectModelCaller = ReflectionModelCaller;

export interface ReflectionCallerObject {
  reflect?: ReflectionModelCaller | undefined;
  generate?: ReflectionModelCaller | undefined;
  call?: ReflectionModelCaller | undefined;
}

export type ReflectionCallerValue = ReflectionModelCaller | ReflectionCallerObject;

export interface RunReflectionOptions {
  modelCaller?: ReflectionCallerValue | undefined;
  reflectModel?: ReflectionCallerValue | undefined;
  model?: ReflectionCallerValue | undefined;
  maxEvents?: number | undefined;
  maxEventsPerReflection?: number | undefined;
  maxEpisodes?: number | undefined;
  cognitionTokenBudget?: number | undefined;
  maxTokens?: number | undefined;
  now?: (() => string) | string | undefined;
}

export type ReflectionOptions = RunReflectionOptions;

export interface ReflectionEngineOptions {
  db: DatabaseSync;
  files: MemoryFiles;
  botId: string;
  workspaceId?: string | null | undefined;
  modelCaller?: ReflectionCallerValue | undefined;
  reflectModel?: ReflectionCallerValue | undefined;
  model?: ReflectionCallerValue | undefined;
  maxEvents?: number | undefined;
  maxEventsPerReflection?: number | undefined;
  maxEpisodes?: number | undefined;
  cognitionTokenBudget?: number | undefined;
  maxTokens?: number | undefined;
  now?: (() => string) | string | undefined;
}

export interface ReflectionResult {
  status: "updated" | "noop";
  reason: string;
  /** True when cognition.md was actually rewritten. */
  changed: boolean;
  /** True when no cognition rewrite happened. */
  skipped: boolean;
  modelCalled: boolean;
  eventsProcessed: number;
  episodesProcessed: number;
  fromEventId: number;
  toEventId: number;
  lastEventId: number;
  fromEpisodeId: number;
  toEpisodeId: number;
  lastEpisodeId: number;
  cognition: string;
  truncated: boolean;
  rewrite: CognitionRewriteResult | null;
  anchorValidation: AnchorValidation | null;
  pendingChecks: PendingCheck[];
  episodesCreated: EpisodeRecord[];
}

const DEFAULT_MAX_EVENTS = 500;
const DEFAULT_MAX_EPISODES = 200;
const SCOPES: ReadonlySet<string> = new Set(["global", "workspace", "bot"]);
const EPISODE_KINDS: ReadonlySet<string> = new Set(["chat_segment", "agent_run"]);
const PENDING_STATUSES: ReadonlySet<string> = new Set(["open", "confirmed", "dismissed"]);

function requireBotId(botId: string): string {
  if (typeof botId !== "string" || botId.trim().length === 0) {
    throw new TypeError("botId must be a non-empty string");
  }
  return botId;
}

function resolvePositiveInt(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  if (value == null) return fallback;
  if (!Number.isFinite(value) || value < 1) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
  return Math.floor(value);
}

function mapReflectionState(row: Record<string, unknown>): ReflectionState {
  const asNum = (v: unknown): number =>
    typeof v === "bigint" ? Number(v) : Number(v ?? 0);
  return {
    bot_id: String(row.bot_id),
    last_event_id: asNum(row.last_event_id),
    last_episode_id: asNum(row.last_episode_id),
    updated_at: typeof row.updated_at === "string" ? row.updated_at : "",
  };
}

/** Persisted reflection cursor for a bot (defaults to 0/0 when never run). */
export function getReflectionState(db: DatabaseSync, botId: string): ReflectionState {
  requireBotId(botId);
  const row = db.prepare("SELECT * FROM reflection_state WHERE bot_id = ?").get(botId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    return { bot_id: botId, last_event_id: 0, last_episode_id: 0, updated_at: "" };
  }
  return mapReflectionState(row);
}

export interface AdvanceReflectionWatermarkInput {
  lastEventId?: number | undefined;
  lastEpisodeId?: number | undefined;
  updatedAt?: string | undefined;
  now?: string | undefined;
}

/** Persist the reflection watermark; omitted ids keep their previous value. */
export function advanceReflectionWatermark(
  db: DatabaseSync,
  botId: string,
  input: AdvanceReflectionWatermarkInput = {},
): ReflectionState {
  requireBotId(botId);
  const current = getReflectionState(db, botId);
  const lastEventId = input.lastEventId == null ? current.last_event_id : input.lastEventId;
  const lastEpisodeId =
    input.lastEpisodeId == null ? current.last_episode_id : input.lastEpisodeId;
  if (!Number.isFinite(lastEventId) || lastEventId < 0) {
    throw new RangeError(`Invalid lastEventId: ${lastEventId}`);
  }
  if (!Number.isFinite(lastEpisodeId) || lastEpisodeId < 0) {
    throw new RangeError(`Invalid lastEpisodeId: ${lastEpisodeId}`);
  }
  const updatedAt = input.updatedAt ?? input.now ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO reflection_state (bot_id, last_event_id, last_episode_id, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (bot_id) DO UPDATE SET
       last_event_id = excluded.last_event_id,
       last_episode_id = excluded.last_episode_id,
       updated_at = excluded.updated_at`,
  ).run(botId, Math.floor(lastEventId), Math.floor(lastEpisodeId), updatedAt);
  return getReflectionState(db, botId);
}

/** Alias for advanceReflectionWatermark. */
export const setReflectionState = advanceReflectionWatermark;

function visibleSql(botId: string, workspaceId: string | null): { sql: string; params: string[] } {
  const parts = ["scope = 'global'"];
  const params: string[] = [];
  if (workspaceId) {
    parts.push("(scope = 'workspace' AND workspace_id = ?)");
    params.push(workspaceId);
  }
  parts.push("(scope = 'bot' AND bot_id = ?)");
  params.push(botId);
  return { sql: `(${parts.join(" OR ")})`, params };
}

function resolveCaller(value: ReflectionCallerValue | undefined): ReflectionModelCaller | undefined {
  if (value == null) return undefined;
  if (typeof value === "function") return value;
  const method = value.reflect ?? value.generate ?? value.call;
  if (typeof method === "function") {
    return (input) => Reflect.apply(method, value, [input]) as Promise<ReflectionModelResult>;
  }
  return undefined;
}

function cognitionTextFromOutput(result: ReflectionModelResult): string {
  if (typeof result === "string") return result;
  return result.cognition ?? result.cognitionMarkdown ?? result.content ?? result.rewrittenCognition ?? "";
}

function pendingInputsFromOutput(result: ReflectionModelResult): ReflectionPendingCheckInput[] {
  if (typeof result === "string") return [];
  return result.pendingChecks ?? result.pending_checks ?? result.conflicts ?? result.uncertainties ?? [];
}

function episodeInputsFromOutput(result: ReflectionModelResult): ReflectionEpisodeInput[] {
  if (typeof result === "string") return [];
  return result.episodes ?? result.newEpisodes ?? [];
}

function relevantEvidenceIds(
  db: DatabaseSync,
  candidates: Array<number | undefined>,
): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const candidate of candidates) {
    if (candidate == null || !Number.isFinite(candidate)) continue;
    const id = Math.floor(candidate);
    if (id <= 0 || seen.has(id) || !eventExists(db, id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function firstAnchorIn(text: string): number | null {
  const match = text.match(/\[#e(\d+)\]/);
  if (!match?.[1]) return null;
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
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
      ...(options.reflectModel ? { reflectModel: options.reflectModel } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.maxEvents != null ? { maxEvents: options.maxEvents } : {}),
      ...(options.maxEventsPerReflection != null
        ? { maxEventsPerReflection: options.maxEventsPerReflection }
        : {}),
      ...(options.maxEpisodes != null ? { maxEpisodes: options.maxEpisodes } : {}),
      ...(options.cognitionTokenBudget != null
        ? { cognitionTokenBudget: options.cognitionTokenBudget }
        : {}),
      ...(options.maxTokens != null ? { maxTokens: options.maxTokens } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    };
  }

  async reflect(options: RunReflectionOptions = {}): Promise<ReflectionResult> {
    const merged: RunReflectionOptions = { ...this.defaults, ...options };
    const budgetSource = merged.cognitionTokenBudget ?? merged.maxTokens;
    const budget =
      budgetSource == null ? undefined : resolvePositiveInt(budgetSource, 1, "cognitionTokenBudget");
    const maxEvents = resolvePositiveInt(
      merged.maxEventsPerReflection ?? merged.maxEvents,
      DEFAULT_MAX_EVENTS,
      "maxEventsPerReflection",
    );
    const maxEpisodes = resolvePositiveInt(merged.maxEpisodes, DEFAULT_MAX_EPISODES, "maxEpisodes");
    const nowIso = (): string => {
      if (typeof merged.now === "function") return merged.now();
      if (typeof merged.now === "string") return merged.now;
      return new Date().toISOString();
    };

    const state = getReflectionState(this.db, this.botId);
    const currentCognition = this.files.readCognition();
    const vis = visibleSql(this.botId, this.workspaceId);

    const eventRows = this.db
      .prepare(
        `SELECT * FROM events WHERE id > ? AND ${vis.sql} ORDER BY id ASC LIMIT ?`,
      )
      .all(state.last_event_id, ...vis.params, maxEvents) as Array<Record<string, unknown>>;
    const deltaEvents: EventRecord[] = eventRows.map((row) => ({
      id: Number(row.id),
      ts: String(row.ts),
      scope: row.scope as MemoryScope,
      workspace_id: typeof row.workspace_id === "string" ? row.workspace_id : null,
      bot_id: typeof row.bot_id === "string" ? row.bot_id : null,
      session_id: typeof row.session_id === "string" ? row.session_id : null,
      actor: row.actor as EventRecord["actor"],
      kind: String(row.kind),
      content: String(row.content),
      meta_json: String(row.meta_json ?? "{}"),
    }));

    const episodeRows = this.db
      .prepare(
        `SELECT * FROM episodes WHERE id > ? AND ${vis.sql} ORDER BY id ASC LIMIT ?`,
      )
      .all(state.last_episode_id, ...vis.params, maxEpisodes) as Array<Record<string, unknown>>;
    const deltaEpisodes: EpisodeRecord[] = episodeRows.map((row) => ({
      id: Number(row.id),
      scope: row.scope as MemoryScope,
      workspace_id: typeof row.workspace_id === "string" ? row.workspace_id : null,
      bot_id: typeof row.bot_id === "string" ? row.bot_id : null,
      session_id: typeof row.session_id === "string" ? row.session_id : null,
      kind: row.kind as EpisodeKind,
      title: String(row.title),
      summary: String(row.summary),
      start_event_id: Number(row.start_event_id),
      end_event_id: Number(row.end_event_id),
      ts: String(row.ts),
    }));

    const baseResult = {
      eventsProcessed: deltaEvents.length,
      episodesProcessed: deltaEpisodes.length,
      fromEventId: state.last_event_id,
      fromEpisodeId: state.last_episode_id,
    };

    if (deltaEvents.length === 0 && deltaEpisodes.length === 0) {
      return {
        ...baseResult,
        status: "noop",
        reason: "No new events or episodes since the reflection watermark",
        changed: false,
        skipped: true,
        modelCalled: false,
        toEventId: state.last_event_id,
        lastEventId: state.last_event_id,
        toEpisodeId: state.last_episode_id,
        lastEpisodeId: state.last_episode_id,
        cognition: currentCognition,
        truncated: false,
        rewrite: null,
        anchorValidation: null,
        pendingChecks: [],
        episodesCreated: [],
      };
    }

    const caller = resolveCaller(merged.modelCaller ?? merged.reflectModel ?? merged.model);
    if (!caller) {
      throw new TypeError(
        "Reflection requires an injected model caller (modelCaller); memory-core ships no model SDK",
      );
    }

    // Read-only inputs for the model. The conventions text is context only;
    // nothing in this module writes that file.
    const conventionsText = this.files.readConventions();
    const raw = await caller({
      botId: this.botId,
      workspaceId: this.workspaceId,
      conventions: conventionsText,
      currentCognition,
      events: deltaEvents,
      episodes: deltaEpisodes,
      lastEventId: state.last_event_id,
      lastEpisodeId: state.last_episode_id,
      cognitionTokenBudget: budget ?? DEFAULT_COGNITION_TOKEN_BUDGET,
    });

    const cognitionRaw = cognitionTextFromOutput(raw);
    if (cognitionRaw.trim().length === 0) {
      throw new Error("Reflection model returned empty cognition; refusing to commit");
    }
    const budgeted =
      budget == null
        ? truncateToBudget(cognitionRaw)
        : truncateToBudget(cognitionRaw, budget);
    const anchorValidation = validateAnchors(this.db, budgeted.content);
    if (anchorValidation.dangling.length > 0) {
      throw new Error(
        `Reflection produced dangling anchors: ${anchorValidation.dangling
          .map((id) => `[#e${id}]`)
          .join(" ")}`,
      );
    }

    const pending = this.preparePendingChecks(
      pendingInputsFromOutput(raw),
      nowIso(),
    );
    const episodeSpecs = this.prepareEpisodeSpecs(
      episodeInputsFromOutput(raw),
      deltaEvents,
    );

    // Commit phase: episodes, then pending checks, then the cognition
    // rewrite, and only then the watermark. Any earlier failure leaves
    // the watermark untouched so the delta is reflected again.
    const episodesCreated: EpisodeRecord[] = [];
    for (const spec of episodeSpecs) {
      episodesCreated.push(createEpisode(this.db, spec));
    }
    const addedPending = this.files.appendPendingChecks(pending);

    let rewrite: CognitionRewriteResult | null = null;
    if (budgeted.content !== currentCognition) {
      rewrite =
        budget == null
          ? this.files.rewriteCognition(budgeted.content)
          : this.files.rewriteCognition(budgeted.content, budget);
    }

    const stamp = nowIso();
    // Episodes created by this very reflection summarize the processed
    // delta, so the episode watermark must move past them too — otherwise
    // the next idle pass would reflect on its own output forever.
    let toEpisodeId =
      deltaEpisodes.length > 0
        ? (deltaEpisodes[deltaEpisodes.length - 1]?.id ?? state.last_episode_id)
        : state.last_episode_id;
    for (const episode of episodesCreated) {
      if (episode.id > toEpisodeId) toEpisodeId = episode.id;
    }
    const advanced = advanceReflectionWatermark(this.db, this.botId, {
      lastEventId:
        deltaEvents.length > 0 ? (deltaEvents[deltaEvents.length - 1]?.id ?? state.last_event_id) : state.last_event_id,
      lastEpisodeId: toEpisodeId,
      updatedAt: stamp,
    });

    const changed = rewrite != null;
    const updatedSomething = changed || addedPending.length > 0 || episodesCreated.length > 0;
    return {
      ...baseResult,
      status: updatedSomething ? "updated" : "noop",
      reason: changed
        ? "Rewrote cognition.md from the incremental delta"
        : "Model returned the current cognition unchanged",
      changed,
      skipped: !changed,
      modelCalled: true,
      toEventId: advanced.last_event_id,
      lastEventId: advanced.last_event_id,
      toEpisodeId: advanced.last_episode_id,
      lastEpisodeId: advanced.last_episode_id,
      cognition: rewrite?.content ?? budgeted.content,
      truncated: budgeted.truncated,
      rewrite,
      anchorValidation,
      pendingChecks: addedPending,
      episodesCreated,
    };
  }

  /** Alias for reflect(), for callers that prefer run() wording. */
  async run(options: RunReflectionOptions = {}): Promise<ReflectionResult> {
    return this.reflect(options);
  }

  private preparePendingChecks(
    inputs: ReflectionPendingCheckInput[],
    stamp: string,
  ): PendingCheck[] {
    const existing = this.files.readPendingChecks();
    const usedIds = new Set(existing.map((check) => check.id));
    const prepared: PendingCheck[] = [];
    for (const item of inputs) {
      const excerpt = (item.conventionExcerpt ?? item.excerpt ?? "").trim();
      const suspicion = (item.suspicion ?? item.reason ?? "").trim();
      if (excerpt.length === 0 || suspicion.length === 0) continue;
      const evidenceCandidates = [
        ...(item.evidenceEventIds ?? []),
        ...(item.evidence ?? []),
        ...(item.eventIds ?? []),
      ];
      const evidenceEventIds = relevantEvidenceIds(this.db, evidenceCandidates);
      const rawConventionId = item.conventionEventId ?? firstAnchorIn(excerpt);
      const conventionEventId =
        rawConventionId != null &&
        Number.isFinite(rawConventionId) &&
        rawConventionId > 0 &&
        eventExists(this.db, Math.floor(rawConventionId))
          ? Math.floor(rawConventionId)
          : null;
      let id = (item.id ?? "").trim();
      if (id.length === 0 || usedIds.has(id)) {
        do {
          id = `pc_${randomUUID().slice(0, 12)}`;
        } while (usedIds.has(id));
      }
      usedIds.add(id);
      const scope: MemoryScope =
        item.scope != null && SCOPES.has(item.scope) ? (item.scope as MemoryScope) : "bot";
      const status: PendingCheckStatus =
        item.status != null && PENDING_STATUSES.has(item.status)
          ? (item.status as PendingCheckStatus)
          : "open";
      prepared.push({
        id,
        scope,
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
      const startEventId = item.startEventId ?? item.start_event_id ?? defaultStart;
      const endEventId = item.endEventId ?? item.end_event_id ?? defaultEnd;
      if (
        startEventId == null ||
        endEventId == null ||
        !Number.isFinite(startEventId) ||
        !Number.isFinite(endEventId) ||
        startEventId > endEventId ||
        !eventExists(this.db, Math.floor(startEventId)) ||
        !eventExists(this.db, Math.floor(endEventId))
      ) {
        throw new Error(
          `Reflection episode "${title}" has an invalid event range (${String(startEventId)}-${String(endEventId)})`,
        );
      }
      const kind: EpisodeKind =
        item.kind != null && EPISODE_KINDS.has(item.kind) ? (item.kind as EpisodeKind) : "chat_segment";
      const scope: MemoryScope =
        item.scope != null && SCOPES.has(item.scope) ? (item.scope as MemoryScope) : "bot";
      const start = Math.floor(startEventId);
      const end = Math.floor(endEventId);
      const episodeWorkspaceId = scope === "global" ? null : this.workspaceId;
      const episodeBotId = scope === "global" ? null : this.botId;
      const duplicate = this.db
        .prepare(
          `SELECT id FROM episodes
           WHERE scope = ? AND workspace_id IS ? AND bot_id IS ?
             AND kind = ? AND title = ? AND summary = ?
             AND start_event_id = ? AND end_event_id = ?
           LIMIT 1`,
        )
        .get(scope, episodeWorkspaceId, episodeBotId, kind, title, summary, start, end);
      if (duplicate) continue;
      specs.push({
        scope,
        workspaceId: episodeWorkspaceId,
        botId: episodeBotId,
        sessionId: item.sessionId ?? null,
        kind,
        title,
        summary,
        startEventId: start,
        endEventId: end,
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

/** Alias for runReflection. */
export const reflectNow = runReflection;

/** Alias for runReflection. */
export const reflect = runReflection;
