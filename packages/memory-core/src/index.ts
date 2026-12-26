import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  appendEvent,
  createEpisode,
  findEventByDedupeKey,
  getEvent,
  listBookmarksSinceLastRollover,
  listEpisodes,
  listRecentUserMessages,
  mapEvent,
  type AppendEventInput,
  type CreateEpisodeInput,
  type EpisodeRecord,
  type EventRecord,
  type ListEpisodesInput,
} from "./events.ts";
import {
  defaultBotDataDir,
  defaultWorkbenchRoot,
  expandHome,
  MemoryFiles,
  validateAnchors,
  type AnchorValidation,
  type CognitionRewriteResult,
  type ConventionLayer,
  type LayeredConventions,
  type PendingCheck,
} from "./files.ts";
import {
  ReflectionEngine,
  getReflectionPendingCounts,
  getReflectionState,
  recordReflectionStatus,
  type ReflectionModelCaller,
  type ReflectionPendingCounts,
  type ReflectionResult,
  type ReflectionState,
  type ReflectionStatus,
  type RunReflectionOptions,
} from "./reflect.ts";
import {
  episodeEvents,
  listEpisodeTimeline,
  segmentUnsegmentedChat,
  type EpisodeTimelineInput,
  type SegmentChatResult,
  type SegmentUnsegmentedOptions,
} from "./segment.ts";
import {
  ContextRenderer,
  type BotIdentityInfo,
  type RenderedContext,
} from "./render.ts";
import {
  advancePart,
  archiveDelegation,
  cancelDelegation,
  claimStewardOperation,
  completeStewardOperation,
  createDelegation,
  ensureBotSession,
  finishDelegation,
  getBotSession,
  getDelegation,
  getPart,
  getStewardOperation,
  listDelegations,
  listDelegationsNeedingReconciliation,
  listParts,
  markDelegationDelivered,
  markStewardOperationExecuted,
  openDatabase,
  recordPartStartEntry,
  releaseStewardOperation,
  setDelegationExecSession,
  setPendingCompaction,
  setPendingRollover,
  transitionDelegation,
  updateBotSessionContextUsage,
  type AdvancePartInput,
  type ArchiveDelegationResult,
  type AdvancePartResult,
  type BotSessionRecord,
  type ClaimStewardOperationInput,
  type ClaimStewardOperationResult,
  type CreateDelegationInput,
  type DelegationRecord,
  type FinishDelegationInput,
  type FinishDelegationResult,
  type ListDelegationsInput,
  type PartRecord,
  type StewardOperationRecord,
  type TransitionDelegationInput,
} from "./schema.ts";
import {
  SessionSteward,
  type SessionStewardOptions,
  type StewardDecision,
  type StewardInput,
} from "./steward.ts";
import {
  checkToolProhibition as evaluateLayeredProhibition,
  type LayeredConventionTexts,
  type ProhibitionVerdict,
  type ToolProhibitionInvocation,
} from "./enforcement.ts";
import {
  memoryEpisodes,
  memoryQuery,
  memoryRead,
  memorySearch,
  type EpisodeCard,
  type EventWindow,
  type MemoryQueryInput,
  type MemoryReadInput,
  type MemorySearchInput,
  type MemoryToolContext,
  type QueryResult,
  type SearchHit,
} from "./tools.ts";

export type {
  AppendEventInput,
  CreateEpisodeInput,
  EpisodeRecord,
  EventRecord,
  ListEpisodesInput,
  MemoryScope,
  EventActor,
  EpisodeKind,
} from "./events.ts";
export { redactSecrets, stripSenderTags } from "./events.ts";
export {
  defaultBotDataDir,
  defaultWorkbenchRoot,
  estimateTokens,
  extractAnchors,
  truncateToBudget,
  validateAnchors,
  DEFAULT_COGNITION_TOKEN_BUDGET,
  MAX_COGNITION_HISTORY,
} from "./files.ts";
export {
  parseProhibitions,
  parseLayerProhibitions,
  evaluateToolProhibition,
  checkToolProhibition,
  normalizeProhibitionPath,
} from "./enforcement.ts";
export type {
  LayeredConventionTexts,
  ParsedProhibition,
  ProhibitionKind,
  ProhibitionLayer,
  ProhibitionVerdict,
  ToolProhibitionInvocation,
} from "./enforcement.ts";
export type { AnchorValidation, AnchorVisibility, CognitionRewriteResult } from "./files.ts";
export type { PendingCheck, PendingCheckResolution, PendingChecksFile, PendingCheckStatus } from "./files.ts";
export { normalizeConventionText } from "./files.ts";
export type { ConventionLayer, LayeredConventions } from "./files.ts";
export type { BotIdentityInfo, RenderedContext } from "./render.ts";
export {
  buildCognitionDeltaTail,
  buildConventionsBlock,
  buildIdentityBlock,
  truncateConventionsForRepaste,
  CONVENTION_REPASTE_CONTEXT_TOKENS,
  CONVENTION_REPASTE_MAX_TOKENS,
  CONVENTION_REPASTE_TOOL_STEPS,
  MEMORY_CAPABILITY_NOTES,
  BOT_BUILTIN_TOOLS_NOTES,
} from "./render.ts";
export {
  assertReadOnlySql,
  memoryEpisodes,
  memoryQuery,
  memoryRead,
  memorySearch,
  visibilityClause,
} from "./tools.ts";
export {
  ReflectionEngine,
  runReflection,
  getReflectionState,
  advanceReflectionWatermark,
  recordReflectionStatus,
  getReflectionPendingCounts,
  REFLECTION_EPISODE_SOURCE,
  REFLECTION_NO_MODEL_REASON,
} from "./reflect.ts";
export type { ReflectionPendingCounts, ReflectionStatus } from "./reflect.ts";
export {
  segmentUnsegmentedChat,
  listEpisodeTimeline,
  episodeEvents,
  deterministicSegmentTitle,
  deterministicSegmentSummary,
  detectConversationLanguage,
  hasConversationLanguageSignal,
  DEFAULT_CHAT_SEGMENT_IDLE_MS,
  CHAT_SEGMENT_SOURCE,
  CHAT_SEGMENT_EVENT_KINDS,
} from "./segment.ts";
export type { ConversationLanguage } from "./segment.ts";
export type {
  ChatSegmentModelCaller,
  ChatSegmentModelInput,
  ChatSegmentModelOutput,
  ChatSegmentModelResult,
  EpisodeTimelineInput,
  SegmentChatResult,
  SegmentUnsegmentedOptions,
} from "./segment.ts";
export {
  findEventByDedupeKey,
  appendDedupeKey,
  listRecentUserMessages,
  listBookmarksSinceLastRollover,
} from "./events.ts";
export { extractCognitionBullets } from "./files.ts";
export type {
  AdvanceReflectionWatermarkInput,
  ReflectionEngineOptions,
  ReflectionEpisodeInput,
  ReflectionModelCaller,
  ReflectionModelInput,
  ReflectionModelOutput,
  ReflectionModelResult,
  ReflectionPendingCheckInput,
  ReflectionResult,
  ReflectionState,
  RunReflectionOptions,
} from "./reflect.ts";
export {
  SessionSteward,
  decideSteward,
  buildHandoffPack,
  formatHandoffPack,
  formatVerbatimConventions,
  buildCheckpointGuidance,
  computeStewardThresholds,
  normalizeStewardModelAction,
  usableTokensFromWindow,
  STEWARD_DEFAULTS,
} from "./steward.ts";
export type {
  ApplyStewardDecisionOptions,
  HandoffDecision,
  HandoffDecisionInput,
  HandoffInput,
  HandoffItemInput,
  HandoffPack,
  VerbatimConventions,
  RunningAgent,
  RunningAgentInput,
  SessionStewardOptions,
  StewardAction,
  StewardCompactionGuidance,
  StewardConfig,
  StewardDecision,
  StewardDecisionSource,
  StewardInput,
  StewardModelAction,
  StewardModelCallback,
  StewardModelInput,
  StewardModelResult,
  StewardThresholds,
} from "./steward.ts";
export type {
  EpisodeCard,
  EventWindow,
  MemoryQueryInput,
  MemoryReadInput,
  MemorySearchInput,
  MemoryToolContext,
  QueryResult,
  SearchHit,
} from "./tools.ts";
export {
  openDatabase,
  openReadOnlyDatabase,
  SCHEMA_SQL,
  ensureBotSession,
  getBotSession,
  getPart,
  listParts,
  advancePart,
  incrementBotSessionEpoch,
  recordCompaction,
  setBotSessionState,
  setPendingRollover,
  setPendingCompaction,
  claimStewardOperation,
  getStewardOperation,
  completeStewardOperation,
  markStewardOperationExecuted,
  releaseStewardOperation,
  STEWARD_OPERATION_LEASE_MS,
  updateBotSessionBaseTokens,
  updateBotSessionContextUsage,
  recordPartStartEntry,
  createDelegation,
  getDelegation,
  listDelegations,
  listDelegationsNeedingReconciliation,
  setDelegationExecSession,
  transitionDelegation,
  cancelDelegation,
  archiveDelegation,
  markDelegationDelivered,
  finishDelegation,
} from "./schema.ts";
export type {
  ArchiveDelegationResult,
  AdvancePartInput,
  AdvancePartResult,
  BotSessionRecord,
  BotSessionState,
  ClaimStewardOperationInput,
  ClaimStewardOperationResult,
  CreateDelegationInput,
  DelegationRecord,
  DelegationRole,
  DelegationStatus,
  DelegationTerminalStatus,
  EnsureBotSessionInput,
  FinishDelegationInput,
  FinishDelegationResult,
  ListDelegationsInput,
  PartRecord,
  StewardOperationAction,
  StewardOperationRecord,
  StewardOperationState,
  TransitionDelegationInput,
} from "./schema.ts";

export interface OpenMemoryOptions {
  botId: string;
  workspaceId?: string;
  root?: string;
  dbPath?: string;
  dataDir?: string;
  /**
   * Identity rendered on every request (name/profile/workspace). A
   * supplier is re-read per render, so profile edits apply on the
   * next request; a static value is replaced via `updateBotIdentity`.
   */
  identity?: BotIdentityInfo | (() => BotIdentityInfo | undefined) | undefined;
  /** Cognition-write lock wait budget in ms (see MemoryFilesOptions). */
  cognitionLockTimeoutMs?: number | undefined;
}

export class Memory {
  readonly botId: string;
  readonly workspaceId: string | undefined;
  readonly root: string;
  readonly dbPath: string;
  readonly dataDir: string;
  readonly files: MemoryFiles;
  private db: DatabaseSync;
  private renderer: ContextRenderer;

  constructor(options: OpenMemoryOptions) {
    this.botId = options.botId;
    this.workspaceId = options.workspaceId;
    this.root = expandHome(options.root ?? defaultWorkbenchRoot());
    this.dbPath = expandHome(options.dbPath ?? join(this.root, "events.sqlite"));
    this.dataDir = expandHome(options.dataDir ?? defaultBotDataDir(this.botId, this.root));
    this.db = openDatabase(this.dbPath);
    this.files = new MemoryFiles({
      dataDir: this.dataDir,
      globalDir: join(this.root, "global"),
      ...(this.workspaceId ? { workspaceDir: join(this.root, "workspaces", this.workspaceId) } : {}),
      ...(options.cognitionLockTimeoutMs !== undefined
        ? { cognitionLockTimeoutMs: options.cognitionLockTimeoutMs }
        : {}),
      anchorValidator: (text) =>
        validateAnchors(this.db, text, {
          botId: this.botId,
          ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
        }),
    });
    this.renderer = new ContextRenderer({
      files: this.files,
      db: this.db,
      botId: this.botId,
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
      ...(options.identity !== undefined ? { identity: options.identity } : {}),
    });
  }

  append(input: Omit<AppendEventInput, "botId" | "workspaceId"> & Partial<AppendEventInput>): EventRecord {
    return appendEvent(this.db, {
      scope: input.scope ?? "bot",
      botId: input.botId ?? this.botId,
      workspaceId: input.workspaceId ?? this.workspaceId ?? null,
      sessionId: input.sessionId ?? null,
      actor: input.actor,
      kind: input.kind,
      content: input.content,
      ...(input.meta ? { meta: input.meta } : {}),
      ...(input.ts ? { ts: input.ts } : {}),
      ...(input.dedupeKey != null ? { dedupeKey: input.dedupeKey } : {}),
    });
  }

  /** The already-captured event for an idempotency key, if one was written. */
  findEventByDedupeKey(dedupeKey: string): EventRecord | undefined {
    return findEventByDedupeKey(this.db, dedupeKey);
  }

  getEvent(id: number): EventRecord | undefined {
    return getEvent(this.db, id);
  }

  createEpisode(
    input: Omit<CreateEpisodeInput, "botId" | "workspaceId"> & Partial<CreateEpisodeInput>,
  ): EpisodeRecord {
    return createEpisode(this.db, {
      scope: input.scope ?? "bot",
      botId: input.botId ?? this.botId,
      workspaceId: input.workspaceId ?? this.workspaceId ?? null,
      sessionId: input.sessionId ?? null,
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      startEventId: input.startEventId,
      endEventId: input.endEventId,
      ...(input.ts ? { ts: input.ts } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
    });
  }

  listEpisodes(input: ListEpisodesInput = {}): EpisodeRecord[] {
    return listEpisodes(this.db, input);
  }

  /** Replace the rendered identity (static-source memories); suppliers stay live without this. */
  updateBotIdentity(identity: BotIdentityInfo): void {
    this.renderer.setIdentity(identity);
  }

  readConventions(): string {
    return this.files.readConventions();
  }

  saveConventions(content: string): void {
    this.files.saveConventions(content);
  }

  readLayeredConventions(): LayeredConventions {
    return this.files.readLayeredConventions();
  }

  /**
   * Verbatim conventions + cognition of one workspace layer, read
   * fresh from disk (PR-13 execution-Agent injection). Only that
   * workspace's two files are read — never another workspace's layer
   * or any Bot's private directory. Missing files read as "".
   */
  readWorkspaceLayer(workspaceId: string): { conventions: string; cognition: string } {
    if (!/^[\w][\w.-]*$/.test(workspaceId) || workspaceId.includes("..")) {
      throw new RangeError(`Invalid workspaceId: ${workspaceId}`);
    }
    const dir = join(this.root, "workspaces", workspaceId);
    const read = (name: string): string => {
      const path = join(dir, name);
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    };
    return { conventions: read("conventions.md"), cognition: read("cognition.md") };
  }

  /**
   * Deterministic tool-layer prohibition check (PR-13): parses the
   * CURRENT three-layer conventions from disk (no caching — the very
   * next call after an edit sees it) and judges one invocation.
   * A blocked verdict appends a secret-redacted audit event
   * (`tool_prohibition_blocked`) unless `options.audit === false`.
   */
  checkToolProhibition(
    invocation: ToolProhibitionInvocation,
    options: { audit?: boolean | undefined; sessionId?: string | null | undefined } = {},
  ): ProhibitionVerdict {
    const layers: LayeredConventionTexts = this.files.readLayeredConventions();
    const verdict = evaluateLayeredProhibition(layers, invocation);
    if (verdict.blocked && options.audit !== false) {
      const command =
        invocation.command ??
        (typeof invocation.args?.command === "string" ? invocation.args.command : undefined);
      this.append({
        actor: "system",
        kind: "tool_prohibition_blocked",
        content: verdict.message,
        sessionId: options.sessionId ?? null,
        meta: {
          prohibitionKind: verdict.kind,
          layer: verdict.layer,
          toolName: invocation.toolName ?? null,
          ...(command !== undefined ? { commandPreview: command.slice(0, 200) } : {}),
        },
      });
    }
    return verdict;
  }

  /** This Bot's newest user messages, newest first, skipping empty content (PR #18 §1). */
  listRecentUserMessages(limit = 5): EventRecord[] {
    return listRecentUserMessages(this.db, this.botId, limit);
  }

  /** This Bot's bookmarks since the latest rollover, newest 5 chronological (PR #18 §1). */
  listBookmarksSinceLastRollover(limit = 5): EventRecord[] {
    return listBookmarksSinceLastRollover(this.db, this.botId, limit);
  }

  /** This Bot's most recent private events, oldest first (handoff enrichment). */
  listRecentEvents(limit = 20): EventRecord[] {
    const bounded = Math.max(1, Math.min(100, Math.floor(limit) || 20));
    const rows = this.db
      .prepare("SELECT * FROM events WHERE scope = 'bot' AND bot_id = ? ORDER BY id DESC LIMIT ?")
      .all(this.botId, bounded) as Array<Record<string, unknown>>;
    return rows.map((row) => mapEvent(row)).reverse();
  }

  readGlobalConventions(): string {
    return this.files.readGlobalConventions();
  }

  saveGlobalConventions(content: string): void {
    this.files.saveGlobalConventions(content);
  }

  readWorkspaceConventions(): string {
    return this.files.readWorkspaceConventions();
  }

  saveWorkspaceConventions(content: string): void {
    this.files.saveWorkspaceConventions(content);
  }

  /** User-only: replace one convention layer (global / workspace / bot) verbatim. */
  saveLayerConventions(layer: ConventionLayer, content: string): void {
    this.files.saveLayerConventions(layer, content);
  }

  addConvention(text: string, eventId?: number): string {
    return this.files.addConvention(text, eventId);
  }

  /** User-only: append one convention line to a chosen layer (global/workspace/bot). */
  addLayerConvention(layer: ConventionLayer, text: string, eventId?: number): string {
    return this.files.addLayerConvention(layer, text, eventId);
  }

  removeConvention(excerpt: string): string {
    return this.files.removeConvention(excerpt);
  }

  readCognition(): string {
    return this.files.readCognition();
  }

  rewriteCognition(content: string, maxTokens?: number): CognitionRewriteResult {
    return maxTokens == null
      ? this.files.rewriteCognition(content)
      : this.files.rewriteCognition(content, maxTokens);
  }

  /** Manual cognition save from the memory panel: archives the replaced version (newest 5 kept). */
  saveCognition(content: string, maxTokens?: number): CognitionRewriteResult {
    return maxTokens == null
      ? this.files.saveCognition(content)
      : this.files.saveCognition(content, maxTokens);
  }

  listCognitionHistory(): string[] {
    return this.files.listCognitionHistory();
  }

  /** Verbatim content of one `cognition.history/` version (name from `listCognitionHistory`). */
  readCognitionHistoryEntry(name: string): string {
    return this.files.readCognitionHistoryEntry(name);
  }

  /**
   * Roll `cognition.md` back to a historical version: the replaced
   * current file is snapshotted into history first (newest 5 kept).
   * No epoch bump — the change surfaces as a delta tail this epoch
   * and as the snapshot from the next epoch on.
   */
  rollbackCognition(name: string): CognitionRewriteResult {
    return this.files.rollbackCognition(name);
  }

  validateCognitionAnchors(text = this.readCognition()): AnchorValidation {
    return validateAnchors(this.db, text, {
      botId: this.botId,
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
    });
  }

  readPendingChecks(): PendingCheck[] {
    return this.files.readPendingChecks();
  }

  /**
   * User-only: approve one pending check. Proposals append their
   * (possibly tweaked) wording to the chosen layer's
   * `conventions.md` with its `[#e<id>]` anchor; conflicts settle as
   * confirmed-reviewed. This is the sole proposal→conventions path.
   */
  approvePendingCheck(
    id: string,
    options: { layer?: ConventionLayer | undefined; text?: string | undefined } = {},
  ): import("./files.ts").PendingCheckResolution {
    return this.files.approvePendingCheck(id, options);
  }

  /** User-only: dismiss one pending check without touching any conventions file. */
  dismissPendingCheck(id: string): PendingCheck {
    return this.files.dismissPendingCheck(id);
  }

  getReflectionState(): ReflectionState {
    return getReflectionState(this.db, this.botId);
  }

  /** Post-cursor counts (events / bookmarks / episodes) for the reflection-status UI. */
  reflectionPendingCounts(): ReflectionPendingCounts {
    return getReflectionPendingCounts(this.db, this.botId, this.workspaceId ?? null);
  }

  /** Epoch-ms of this Bot's most recently captured event, or null when none. */
  lastEventTimestampMs(): number | null {
    const row = this.db
      .prepare(
        "SELECT ts FROM events WHERE scope = 'bot' AND bot_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get(this.botId) as Record<string, unknown> | undefined;
    if (!row || typeof row.ts !== "string") return null;
    const parsed = Date.parse(row.ts);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /** Record a reflection lifecycle transition without moving the cursor. */
  recordReflectionStatus(input: {
    status: ReflectionStatus;
    reason?: string | undefined;
    now?: string | undefined;
  }): ReflectionState {
    return recordReflectionStatus(this.db, this.botId, input);
  }

  /**
   * Segment unsegmented captured chat events into `chat_segment`
   * episodes (PR-12). Idle-gated unless `force`; model failures fall
   * back to a deterministic summary inside the segmenter.
   */
  async segmentChat(
    options: Omit<SegmentUnsegmentedOptions, "botId"> & Partial<Pick<SegmentUnsegmentedOptions, "botId">> = {},
  ): Promise<SegmentChatResult> {
    return segmentUnsegmentedChat(this.db, {
      ...options,
      botId: this.botId,
      ...(options.workspaceId !== undefined ? {} : this.workspaceId ? { workspaceId: this.workspaceId } : {}),
    });
  }

  /** Reverse-chronological episode timeline visible to this Bot. */
  episodeTimeline(input: EpisodeTimelineInput = {}): EpisodeRecord[] {
    return listEpisodeTimeline(this.db, {
      ...input,
      botId: this.botId,
      ...(input.workspaceId !== undefined ? {} : this.workspaceId ? { workspaceId: this.workspaceId } : {}),
    });
  }

  /** Raw events inside one visible episode's range (timeline expand view). */
  episodeEvents(episodeId: number, limit?: number): EventRecord[] | undefined {
    return episodeEvents(this.db, {
      botId: this.botId,
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
      episodeId,
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  /**
   * Run one idle reflection pass over events/episodes newer than the
   * persisted watermark. The model caller is injected; memory-core ships
   * no model SDK.
   */
  async reflect(
    modelCaller?: ReflectionModelCaller,
    options: RunReflectionOptions = {},
  ): Promise<ReflectionResult> {
    const engine = new ReflectionEngine({
      db: this.db,
      files: this.files,
      botId: this.botId,
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
      ...(modelCaller ? { modelCaller } : {}),
    });
    return engine.reflect(options);
  }

  ensureBotSession(
    input: string | { sessionId?: string | undefined; now?: number | undefined; startEntry?: string | null | undefined } = {},
  ): BotSessionRecord {
    const parsed = typeof input === "string" ? { sessionId: input } : input;
    return ensureBotSession(this.db, {
      botId: this.botId,
      sessionId: parsed.sessionId ?? this.botId,
      ...(parsed.now != null ? { now: parsed.now } : {}),
      ...(parsed.startEntry !== undefined ? { startEntry: parsed.startEntry } : {}),
    });
  }

  getBotSession(): BotSessionRecord | undefined {
    return getBotSession(this.db, this.botId);
  }

  getPart(part: number): PartRecord | undefined {
    return getPart(this.db, this.botId, part);
  }

  listParts(limit?: number): PartRecord[] {
    return listParts(this.db, this.botId, limit);
  }

  advanceBotSessionPart(input: AdvancePartInput = {}): AdvancePartResult {
    return advancePart(this.db, this.botId, input);
  }

  /**
   * Backfill the current part's `start_entry` when it only became
   * readable after the part started (PR #14 §4.5; part 1 in
   * particular). First write wins — never overwrites an anchor
   * recorded at rollover/creation.
   */
  recordPartStartEntry(startEntry: string, now?: number): PartRecord | undefined {
    return recordPartStartEntry(this.db, this.botId, startEntry, now);
  }

  /** Record the latest worker-reported context occupancy (PR-13). */
  recordContextUsage(
    input: { contextTokens?: number | null | undefined; windowTokens?: number | null | undefined },
    now?: number,
  ): BotSessionRecord {
    return updateBotSessionContextUsage(this.db, this.botId, input, now);
  }

  /** Record (or clear, with `null`) a rollover deferred to the next turn boundary. */
  setPendingRollover(reason: string | null, now?: number): BotSessionRecord {
    return setPendingRollover(this.db, this.botId, reason, now);
  }

  /** Record (or clear, with `null`) a compaction deferred to the next turn boundary. */
  setPendingCompaction(
    value: { operationId: string; reason?: string | null } | null,
    now?: number,
  ): BotSessionRecord {
    return setPendingCompaction(this.db, this.botId, value, now);
  }

  /** Claim or adopt this Bot's single in-flight steward operation. */
  claimStewardOperation(
    input: Omit<ClaimStewardOperationInput, "botId">,
  ): ClaimStewardOperationResult {
    return claimStewardOperation(this.db, { ...input, botId: this.botId });
  }

  getStewardOperation(operationId: string): StewardOperationRecord | undefined {
    return getStewardOperation(this.db, operationId);
  }

  completeStewardOperation(operationId: string, now?: number): StewardOperationRecord {
    return completeStewardOperation(this.db, operationId, now);
  }

  /** Persist local execution (reset/compact done) before completion bookkeeping. */
  markStewardOperationExecuted(operationId: string, now?: number): StewardOperationRecord {
    return markStewardOperationExecuted(this.db, operationId, now);
  }

  /** Release a failed in-flight operation so a retry can claim afresh. */
  releaseStewardOperation(operationId: string, now?: number): boolean {
    return releaseStewardOperation(this.db, operationId, now);
  }

  // -- Delegations (PR-5) ----------------------------------------------------

  createDelegation(
    input: Omit<CreateDelegationInput, "botId"> & Partial<Pick<CreateDelegationInput, "botId">>,
  ): DelegationRecord {
    return createDelegation(this.db, {
      ...input,
      botId: input.botId ?? this.botId,
      workspaceId: input.workspaceId ?? this.workspaceId ?? "",
    });
  }

  getDelegation(execId: string): DelegationRecord | undefined {
    return getDelegation(this.db, execId);
  }

  /** This Bot's delegations by default; pass `botId` only for the unscoped reconcile scan. */
  listDelegations(
    input: ListDelegationsInput = {},
  ): DelegationRecord[] {
    return listDelegations(this.db, { botId: this.botId, ...input });
  }

  /** In-flight plus undelivered-terminal delegations for this Bot, oldest first. */
  listDelegationsNeedingReconciliation(limit?: number, offset?: number): DelegationRecord[] {
    return listDelegationsNeedingReconciliation(this.db, { botId: this.botId, limit, offset });
  }

  setDelegationExecSession(execId: string, execSession: string, now?: number): DelegationRecord {
    return setDelegationExecSession(this.db, execId, execSession, now);
  }

  /**
   * Guarded transition; `undefined` when not valid from the current
   * status — notably, a `cancelled` row can never be overwritten.
   */
  transitionDelegation(
    execId: string,
    input: TransitionDelegationInput,
  ): DelegationRecord | undefined {
    return transitionDelegation(this.db, execId, input);
  }

  /** Lock as `cancelled` (idempotent; terminal rows return unchanged). */
  cancelDelegation(execId: string, now?: number): DelegationRecord {
    return cancelDelegation(this.db, execId, now);
  }

  /** Archive a terminal delegation (PR #19); null when the row is unknown. */
  archiveDelegation(execId: string, now?: number): ArchiveDelegationResult | null {
    return archiveDelegation(this.db, execId, now);
  }

  /** Flip `delivered` 0 -> 1 for a terminal row (strictly idempotent). */
  markDelegationDelivered(execId: string, now?: number): DelegationRecord {
    return markDelegationDelivered(this.db, execId, now);
  }

  /** Atomically finish: `agent_result` event + `agent_run` episode + terminal status. */
  finishDelegation(execId: string, input: FinishDelegationInput): FinishDelegationResult {
    return finishDelegation(this.db, execId, input);
  }

  /** A SessionSteward bound to this memory's database and bot identity. */
  createSteward(options: SessionStewardOptions = {}): SessionSteward {
    return new SessionSteward({
      ...options,
      db: options.db ?? this.db,
      botId: options.botId ?? this.botId,
      sessionId: options.sessionId ?? this.botId,
    });
  }

  async decideSteward(
    input: StewardInput,
    options: SessionStewardOptions = {},
  ): Promise<StewardDecision> {
    return this.createSteward(options).decide(input);
  }

  render(epoch: number): RenderedContext {
    return this.renderer.render(epoch);
  }

  memory_episodes(input: ListEpisodesInput = {}): EpisodeCard[] {
    return memoryEpisodes(this.toolContext(), input);
  }

  memory_search(input: MemorySearchInput): SearchHit[] {
    return memorySearch(this.toolContext(), input);
  }

  memory_read(input: MemoryReadInput): EventWindow {
    return memoryRead(this.toolContext(), input);
  }

  memory_query(input: MemoryQueryInput): QueryResult {
    return memoryQuery(this.toolContext(), input);
  }

  close(): void {
    this.db.close();
  }

  private toolContext(): MemoryToolContext {
    return {
      db: this.db,
      dbPath: this.dbPath,
      botId: this.botId,
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
    };
  }
}

export function openMemory(options: OpenMemoryOptions): Memory {
  return new Memory(options);
}
