import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  appendEvent,
  createEpisode,
  getEvent,
  listEpisodes,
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
  type PendingCheck,
} from "./files.ts";
import {
  ReflectionEngine,
  getReflectionState,
  type ReflectionCallerValue,
  type ReflectionResult,
  type ReflectionState,
  type RunReflectionOptions,
} from "./reflect.ts";
import { ContextRenderer, type RenderedContext } from "./render.ts";
import {
  advancePart,
  ensureBotSession,
  getBotSession,
  getPart,
  listParts,
  openDatabase,
  type AdvancePartInput,
  type AdvancePartResult,
  type BotSessionRecord,
  type PartRecord,
} from "./schema.ts";
import {
  SessionSteward,
  type SessionStewardOptions,
  type StewardDecision,
  type StewardInput,
} from "./steward.ts";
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
export { redactSecrets } from "./events.ts";
export {
  defaultBotDataDir,
  defaultWorkbenchRoot,
  extractAnchors,
  truncateToBudget,
  validateAnchors,
  DEFAULT_COGNITION_TOKEN_BUDGET,
  MAX_COGNITION_HISTORY,
} from "./files.ts";
export type { AnchorValidation, CognitionRewriteResult } from "./files.ts";
export type { PendingCheck, PendingChecksFile, PendingCheckStatus } from "./files.ts";
export type { RenderedContext } from "./render.ts";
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
  reflectNow,
  reflect,
  getReflectionState,
  advanceReflectionWatermark,
  setReflectionState,
} from "./reflect.ts";
export type {
  AdvanceReflectionWatermarkInput,
  ReflectionCallerObject,
  ReflectionCallerValue,
  ReflectionEngineOptions,
  ReflectionEpisodeInput,
  ReflectionModelCaller,
  ReflectionModelInput,
  ReflectionModelOutput,
  ReflectionModelResult,
  ReflectionOptions,
  ReflectionPendingCheckInput,
  ReflectionResult,
  ReflectionState,
  ReflectModelCaller,
  RunReflectionOptions,
} from "./reflect.ts";
export {
  SessionSteward,
  createSessionSteward,
  decideSteward,
  buildHandoffPack,
  formatHandoffPack,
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
  RunningAgent,
  RunningAgentInput,
  SessionStewardOptions,
  StewardAction,
  StewardCompactionGuidance,
  StewardConfig,
  StewardContext,
  StewardDecision,
  StewardDecisionInput,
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
  bumpBotSessionEpoch,
  recordCompaction,
  setBotSessionState,
  setPendingRollover,
  updateBotSessionBaseTokens,
} from "./schema.ts";
export type {
  AdvancePartInput,
  AdvancePartResult,
  BotSessionRecord,
  BotSessionState,
  EnsureBotSessionInput,
  PartRecord,
} from "./schema.ts";

export interface OpenMemoryOptions {
  botId: string;
  workspaceId?: string;
  root?: string;
  dbPath?: string;
  dataDir?: string;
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
      anchorValidator: (text) => validateAnchors(this.db, text),
    });
    this.renderer = new ContextRenderer({
      files: this.files,
      db: this.db,
      botId: this.botId,
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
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
    });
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
    });
  }

  listEpisodes(input: ListEpisodesInput = {}): EpisodeRecord[] {
    return listEpisodes(this.db, input);
  }

  readConventions(): string {
    return this.files.readConventions();
  }

  saveConventions(content: string): void {
    this.files.saveConventions(content);
  }

  addConvention(text: string, eventId?: number): string {
    return this.files.addConvention(text, eventId);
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

  listCognitionHistory(): string[] {
    return this.files.listCognitionHistory();
  }

  validateCognitionAnchors(text = this.readCognition()): AnchorValidation {
    return validateAnchors(this.db, text);
  }

  readPendingChecks(): PendingCheck[] {
    return this.files.readPendingChecks();
  }

  getReflectionState(): ReflectionState {
    return getReflectionState(this.db, this.botId);
  }

  /**
   * Run one idle reflection pass over events/episodes newer than the
   * persisted watermark. The model caller is injected; memory-core ships
   * no model SDK. Accepts reflect(modelCaller, options?) or
   * reflect({ modelCaller, ...options }).
   */
  async reflect(
    modelCaller?: ReflectionCallerValue,
    options: RunReflectionOptions = {},
  ): Promise<ReflectionResult> {
    let caller: ReflectionCallerValue | undefined = modelCaller;
    let merged = options;
    if (
      caller != null &&
      typeof caller === "object" &&
      ("modelCaller" in caller || "reflectModel" in caller || "model" in caller)
    ) {
      merged = { ...(caller as RunReflectionOptions), ...options };
      caller = undefined;
    }
    const engine = new ReflectionEngine({
      db: this.db,
      files: this.files,
      botId: this.botId,
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
      ...(caller ? { modelCaller: caller } : {}),
    });
    return engine.reflect(merged);
  }

  /** Alias for reflect(). */
  async runReflection(
    modelCaller?: ReflectionCallerValue,
    options: RunReflectionOptions = {},
  ): Promise<ReflectionResult> {
    return this.reflect(modelCaller, options);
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
