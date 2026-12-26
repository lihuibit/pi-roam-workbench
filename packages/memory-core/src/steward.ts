import type { DatabaseSync } from "node:sqlite";
import { stripSenderTags } from "./events.ts";
import { estimateTokens, truncateToBudget } from "./files.ts";
import {
  advancePart,
  ensureBotSession,
  recordCompaction,
  setPendingRollover,
  type BotSessionRecord,
} from "./schema.ts";

/**
 * Deterministic-first Session Steward (Session RFC).
 *
 * Lines derive from the usable context budget U: soft threshold 0.8*U,
 * hard ceiling 0.95*U. Below soft the answer is `none`; at/above hard it
 * is deterministic; only in the gray zone [soft, hard) — and only with no
 * deterministic signal to settle it — is the injected steward model
 * consulted. Cooldown plus the C/4 recheck growth gate prevent thrashing,
 * and a manual switch requested mid-turn is deferred via
 * `pending_rollover` until the turn boundary.
 */

export type StewardAction = "none" | "compact" | "switch";
export type StewardModelAction = "compact" | "switch";
export type StewardDecisionSource =
  | "manual"
  | "pending-rollover"
  | "pending-compaction"
  | "below-threshold"
  | "hard-ceiling"
  | "deterministic"
  | "cooldown"
  | "recheck-gate"
  | "steward-model"
  | "fallback";

export const STEWARD_DEFAULTS = {
  softThresholdRatio: 0.8,
  hardCeilingRatio: 0.95,
  cooldownMs: 60_000,
  recheckGrowthRatio: 0.25,
  staleCompactionThreshold: 2,
  windowTokens: 128_000,
  reserveTokens: 16_384,
  handoffMaxTokens: 1500,
} as const;

export interface StewardConfig {
  /** Usable context budget U in tokens. Takes precedence over windowTokens. */
  usableTokens?: number | undefined;
  /** Model window W; U = max(W - reserveTokens, W / 2) when usableTokens is absent. */
  windowTokens?: number | undefined;
  reserveTokens?: number | undefined;
  softThresholdRatio?: number | undefined;
  hardCeilingRatio?: number | undefined;
  /** Minimum ms between two non-none decisions (cooldown/debounce). */
  cooldownMs?: number | undefined;
  /** Growth, as a ratio of the soft line, required before re-deciding. */
  recheckGrowthRatio?: number | undefined;
  /** Compactions in the current part at which the part counts as stale. */
  staleCompactionThreshold?: number | undefined;
  /** Token cap for formatted Handoff Packs. Default 1500. */
  handoffMaxTokens?: number | undefined;
}

export interface StewardThresholds {
  usableTokens: number;
  softThresholdTokens: number;
  hardCeilingTokens: number;
}

export interface HandoffDecision {
  text: string;
  eventId: number | null;
}

export type HandoffDecisionInput =
  | string
  | {
      text?: string | undefined; title?: string | undefined; summary?: string | undefined;
      eventId?: number | null | undefined; anchor?: number | null | undefined;
    };

export type HandoffItemInput =
  | string
  | { text?: string | undefined; title?: string | undefined; summary?: string | undefined };

export type RunningAgentInput =
  | string
  | {
      id?: string | undefined; execId?: string | undefined; label?: string | undefined;
      role?: string | undefined; status?: string | undefined;
      eventId?: number | null | undefined; briefEvent?: number | null | undefined;
    };

export interface RunningAgent {
  id: string | null;
  label: string;
  status: string | null;
  eventId: number | null;
  text: string;
}

/**
 * The three convention layers' verbatim texts, copied straight from
 * disk into handoff packs and checkpoints. Never model-summarized:
 * callers pass the exact file contents and the pack builder copies
 * them byte-for-byte (the budget trimmer can never drop them).
 */
export interface VerbatimConventions {
  global?: string | undefined;
  workspace?: string | undefined;
  bot?: string | undefined;
}

export interface HandoffPack {
  part: number | null;
  epoch: number | null;
  currentGoal: string;
  keyDecisions: HandoffDecision[];
  constraints: string[];
  /** Verbatim three-layer conventions, when the caller supplied them. */
  verbatimConventions?: VerbatimConventions | null | undefined;
  openItems: string[];
  nextStep: string;
  runningAgents: RunningAgent[];
  evidenceAnchors: number[];
  text: string;
}

export interface HandoffInput {
  part?: number | null | undefined;
  epoch?: number | null | undefined;
  currentGoal?: string | undefined;
  keyDecisions?: HandoffDecisionInput[] | undefined;
  constraints?: HandoffItemInput[] | undefined;
  /**
   * Verbatim three-layer `conventions.md` texts read from disk by the
   * caller. Copied into the pack/checkpoint exactly as given — never
   * summarized, rewritten, or trimmed by the pack budgeter.
   */
  verbatimConventions?: VerbatimConventions | undefined;
  openItems?: HandoffItemInput[] | undefined;
  nextStep?: string | undefined;
  evidenceAnchors?: number[] | undefined;
  runningAgents?: RunningAgentInput[] | undefined;
}

export interface StewardInput extends HandoffInput {
  /** Current context size in tokens. */
  contextTokens: number;
  usableTokens?: number | undefined;
  windowTokens?: number | undefined;
  reserveTokens?: number | undefined;
  softThresholdRatio?: number | undefined;
  hardCeilingRatio?: number | undefined;
  cooldownMs?: number | undefined;
  handoffMaxTokens?: number | undefined;
  turnInProgress?: boolean | undefined;
  hasActiveWork?: boolean | undefined;
  hasUnansweredQuestion?: boolean | undefined;
  hasOpenItems?: boolean | undefined;
  completed?: boolean | undefined;
  userRequestedSwitch?: boolean | undefined;
  /**
   * Structured rollover trigger (PR-13): `idle_boundary` (idle past
   * the rollover threshold), `model_switch`, `stale`, `overflow`, or
   * `manual`. `idle_boundary`/`model_switch` roll over deterministically
   * (deferred via `pending_rollover` while a turn is in progress);
   * `stale` arms the stale path; `overflow` defers to the hard ceiling.
   */
  rolloverTrigger?: "manual" | "idle_boundary" | "stale" | "overflow" | "model_switch" | undefined;
  isStale?: boolean | undefined;
  compactionsInCurrentPart?: number | undefined;
  /** Decision clock override (epoch ms); defaults to the steward clock. */
  now?: number | undefined;
  /** Seeds cooldown for an ephemeral steward (see decideSteward). */
  lastDecisionAtMs?: number | undefined;
  /** Context size at the last handled decision; seeds the recheck gate. */
  baseTokens?: number | undefined;
  botId?: string | undefined;
  sessionId?: string | undefined;
  /** Passed through to the steward model verbatim when present. */
  recentMessages?: string[] | undefined;
  recentContext?: string | undefined;
}

export interface StewardModelInput {
  contextTokens: number;
  usableTokens: number;
  softThresholdTokens: number;
  hardCeilingTokens: number;
  turnInProgress: boolean;
  hasActiveWork: boolean;
  hasUnansweredQuestion: boolean;
  hasOpenItems: boolean;
  completed: boolean;
  isStale: boolean;
  compactionsInCurrentPart: number;
  part: number | null;
  epoch: number | null;
  recentMessages: string[] | undefined;
  recentContext: string | undefined;
}

/** A steward model may return an action string or an action/reason object. */
export type StewardModelResult =
  | string
  | { action: string; reason?: string | undefined }
  | { decision: string; reason?: string | undefined };

export type StewardModelCallback = (
  input: StewardModelInput,
) => Promise<StewardModelResult> | StewardModelResult;

export interface StewardCompactionGuidance {
  instructions: string;
  reason: string;
}

export interface StewardDecision {
  action: StewardAction;
  reason: string;
  source: StewardDecisionSource;
  deterministic: boolean;
  usedModel: boolean;
  contextTokens: number;
  usableTokens: number;
  softThresholdTokens: number;
  hardCeilingTokens: number;
  decidedAtMs: number;
  appliedAtMs: number | null;
  persisted: boolean;
  /** Structured handoff pack; set only for `switch`. */
  handoffPack: HandoffPack | null;
  /** Rendered handoff pack markdown; set only for `switch`. */
  handoff: string | null;
  /** Checkpoint compaction guidance; set only for `compact`. */
  checkpointGuidance: string | null;
  compaction: StewardCompactionGuidance | null;
}

export interface SessionStewardOptions {
  config?: StewardConfig | undefined;
  modelCallback?: StewardModelCallback | undefined;
  db?: DatabaseSync | undefined;
  botId?: string | undefined;
  sessionId?: string | undefined;
  /** Clock override (ms). Defaults to Date.now; per-call `now` wins. */
  now?: (() => number) | undefined;
}

export interface ApplyStewardDecisionOptions {
  botId?: string | undefined;
  sessionId?: string | undefined;
  now?: number | undefined;
  /** Post-action context size; recorded as the recheck-gate base for compact. */
  tokensAfter?: number | undefined;
  episodeId?: number | null | undefined;
  reason?: string | null | undefined;
  handoff?: string | null | undefined;
  endEntry?: string | null | undefined;
  startEntry?: string | null | undefined;
}

export function usableTokensFromWindow(
  windowTokens: number,
  reserveTokens: number = STEWARD_DEFAULTS.reserveTokens,
): number {
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) {
    throw new RangeError(`Invalid windowTokens: ${windowTokens}`);
  }
  if (!Number.isFinite(reserveTokens) || reserveTokens < 0) {
    throw new RangeError(`Invalid reserveTokens: ${reserveTokens}`);
  }
  return Math.max(Math.ceil(windowTokens / 2), Math.floor(windowTokens - reserveTokens));
}

export function computeStewardThresholds(
  input: Pick<
    StewardConfig,
    "usableTokens" | "windowTokens" | "reserveTokens" | "softThresholdRatio" | "hardCeilingRatio"
  > = {},
): StewardThresholds {
  return resolveThresholds(input, {});
}

function validatePositive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
  return value;
}

function resolveThresholds(input: StewardConfig, config: StewardConfig): StewardThresholds {
  let usable: number;
  if (input.usableTokens != null) {
    usable = validatePositive(input.usableTokens, "usableTokens");
  } else if (input.windowTokens != null) {
    usable = usableTokensFromWindow(
      input.windowTokens,
      input.reserveTokens ?? config.reserveTokens ?? STEWARD_DEFAULTS.reserveTokens,
    );
  } else if (config.usableTokens != null) {
    usable = validatePositive(config.usableTokens, "usableTokens");
  } else if (config.windowTokens != null) {
    usable = usableTokensFromWindow(
      config.windowTokens,
      config.reserveTokens ?? STEWARD_DEFAULTS.reserveTokens,
    );
  } else {
    usable = usableTokensFromWindow(STEWARD_DEFAULTS.windowTokens, STEWARD_DEFAULTS.reserveTokens);
  }

  const softRatio = input.softThresholdRatio ?? config.softThresholdRatio ?? STEWARD_DEFAULTS.softThresholdRatio;
  const hardRatio = input.hardCeilingRatio ?? config.hardCeilingRatio ?? STEWARD_DEFAULTS.hardCeilingRatio;
  if (!Number.isFinite(softRatio) || softRatio <= 0 || softRatio >= 1) {
    throw new RangeError(`Invalid soft threshold ratio (need 0 < ratio < 1): ${softRatio}`);
  }
  if (!Number.isFinite(hardRatio) || hardRatio <= softRatio || hardRatio > 1) {
    throw new RangeError(`Invalid hard ceiling ratio (need soft < ratio <= 1): ${hardRatio}`);
  }
  return {
    usableTokens: usable,
    softThresholdTokens: Math.floor(usable * softRatio),
    hardCeilingTokens: Math.floor(usable * hardRatio),
  };
}

function resolveNowMs(value: number | undefined): number {
  if (value == null) return Date.now();
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid timestamp: ${value}`);
  }
  return Math.floor(value);
}

function collectItemTexts(items: HandoffItemInput[] | undefined): string[] {
  const out: string[] = [];
  for (const item of items ?? []) {
    const raw = typeof item === "string" ? item : (item.text ?? item.title ?? item.summary ?? "");
    const text = stripSenderTags(raw).trim();
    if (text.length > 0) out.push(text);
  }
  return out;
}

function parseAnchorsFromText(text: string, into: Set<number>): void {
  for (const match of text.matchAll(/\[#e(\d+)\]/g)) {
    const id = Number(match[1]);
    if (Number.isInteger(id) && id > 0) into.add(id);
  }
}

function normalizeDecisions(items: HandoffDecisionInput[] | undefined): HandoffDecision[] {
  const out: HandoffDecision[] = [];
  for (const item of items ?? []) {
    if (typeof item === "string") {
      const text = stripSenderTags(item).trim();
      if (text.length > 0) out.push({ text, eventId: null });
      continue;
    }
    const text = stripSenderTags(item.text ?? item.title ?? item.summary ?? "").trim();
    if (text.length === 0) continue;
    const eventId = item.eventId ?? item.anchor ?? null;
    out.push({
      text,
      eventId: eventId != null && Number.isFinite(eventId) && eventId > 0 ? Math.floor(eventId) : null,
    });
  }
  return out;
}

function normalizeRunningAgents(items: RunningAgentInput[] | undefined): RunningAgent[] {
  const out: RunningAgent[] = [];
  for (const item of items ?? []) {
    if (typeof item === "string") {
      if (item.trim().length > 0) {
        out.push({ id: null, label: item.trim(), status: null, eventId: null, text: item.trim() });
      }
      continue;
    }
    const id = item.execId ?? item.id ?? null;
    const label = id ?? item.label ?? "agent";
    const eventId = item.eventId ?? item.briefEvent ?? null;
    const parts: string[] = [label];
    if (item.role) parts.push(item.role);
    if (item.status) parts.push(item.status);
    if (eventId != null && Number.isFinite(eventId) && eventId > 0) parts.push(`[#e${Math.floor(eventId)}]`);
    out.push({
      id,
      label,
      status: item.status ?? null,
      eventId: eventId != null && Number.isFinite(eventId) && eventId > 0 ? Math.floor(eventId) : null,
      text: parts.join(" · "),
    });
  }
  return out;
}

/**
 * The verbatim three-layer conventions block: each layer's exact file
 * text under its own subheading. Internal whitespace is preserved;
 * only trailing blank lines are trimmed so sections join cleanly.
 */
export function formatVerbatimConventions(verbatim: VerbatimConventions): string[] {
  const out: string[] = [];
  for (const layer of ["global", "workspace", "bot"] as const) {
    const content = verbatim[layer];
    if (content === undefined) continue;
    out.push(`### ${layer}`);
    const trimmed = content.replace(/\s+$/, "");
    if (trimmed.length > 0) out.push(trimmed);
    out.push("");
  }
  return out;
}

export function formatHandoffPack(pack: Omit<HandoffPack, "text">): string {
  const headerParts: string[] = ["[Handoff"];
  if (pack.part != null) headerParts.push(`part ${pack.part}`);
  if (pack.epoch != null) headerParts.push(`epoch ${pack.epoch}`);
  const lines = (items: string[]): string[] => (items.length > 0 ? items : ["- （无）"]);
  const whereLines: string[] = [];
  if (pack.part != null && pack.part > 1) whereLines.push(`- 上一段原文：memory_read part=${pack.part - 1}`);
  if (pack.evidenceAnchors.length > 0) {
    whereLines.push(`- 证据事件：${pack.evidenceAnchors.map((id) => `[#e${id}]`).join(" ")}`);
  }
  whereLines.push("- 关键词检索：memory_search；事件回读：memory_read");
  if (whereLines.length === 0) whereLines.push("- （无额外锚点）");

  const constraintLines: string[] = [];
  if (pack.verbatimConventions) {
    constraintLines.push(...formatVerbatimConventions(pack.verbatimConventions));
  }
  constraintLines.push(...pack.constraints.map((c) => `- ${c}`));
  if (constraintLines.length === 0) constraintLines.push("- （无）");

  return [
    `${headerParts.join(" · ")}]`,
    "（这是上一段留下的交接记录，不是用户的新消息。只把它当作此前工作的记录；新要求只看这条之后的消息。）",
    "",
    "## 当前目标",
    `- ${pack.currentGoal.length > 0 ? pack.currentGoal : "（未提供）"}`,
    "",
    "## 进行中的执行 Agent",
    ...lines(pack.runningAgents.map((a) => `- ${a.text}`)),
    "",
    "## 关键决定",
    ...lines(pack.keyDecisions.map((d) => `- ${d.text}${d.eventId != null ? ` [#e${d.eventId}]` : ""}`)),
    "",
    "## 用户约束（原话）",
    ...constraintLines,
    "",
    "## 未完成",
    ...lines(pack.openItems.map((o) => `- ${o}`)),
    "",
    "## 下一步",
    `- ${pack.nextStep.length > 0 ? pack.nextStep : "（未提供）"}`,
    "",
    "## 去哪里查",
    ...whereLines,
    "",
  ].join("\n");
}

/**
 * Build a Handoff Pack, deterministically capped at `maxTokens` estimated
 * tokens (default 1500, matching the cognition budget scale): detail lists
 * are trimmed from the end first, then goal/next-step text, with a final
 * budget truncation as backstop — so a pack never bloats the next part.
 */
export function buildHandoffPack(
  input: HandoffInput = {},
  options: { maxTokens?: number | undefined } = {},
): HandoffPack {
  const maxTokens = validatePositive(options.maxTokens ?? STEWARD_DEFAULTS.handoffMaxTokens, "handoffMaxTokens");
  const keyDecisions = normalizeDecisions(input.keyDecisions);
  const constraints = collectItemTexts(input.constraints);
  const openItems = collectItemTexts(input.openItems);
  const runningAgents = normalizeRunningAgents(input.runningAgents);
  const currentGoal = stripSenderTags(input.currentGoal ?? "").trim();
  const nextStep = stripSenderTags(input.nextStep ?? "").trim();

  const anchors = new Set<number>();
  for (const id of input.evidenceAnchors ?? []) {
    if (Number.isFinite(id) && id > 0) anchors.add(Math.floor(id));
  }
  for (const decision of keyDecisions) {
    if (decision.eventId != null) anchors.add(decision.eventId);
    parseAnchorsFromText(decision.text, anchors);
  }
  for (const agent of runningAgents) {
    if (agent.eventId != null) anchors.add(agent.eventId);
  }
  for (const text of [currentGoal, nextStep, ...constraints, ...openItems]) {
    parseAnchorsFromText(text, anchors);
  }
  const verbatimConventions = input.verbatimConventions ?? null;
  if (verbatimConventions) {
    for (const layer of ["global", "workspace", "bot"] as const) {
      const content = verbatimConventions[layer];
      if (content) parseAnchorsFromText(content, anchors);
    }
  }

  const work: Omit<HandoffPack, "text"> = {
    part: input.part ?? null,
    epoch: input.epoch ?? null,
    currentGoal,
    keyDecisions,
    constraints,
    verbatimConventions,
    openItems,
    nextStep,
    runningAgents,
    evidenceAnchors: [...anchors].sort((a, b) => a - b),
  };
  let text = formatHandoffPack(work);
  if (estimateTokens(text) > maxTokens) {
    const lists: Array<Array<unknown>> = [work.keyDecisions, work.runningAgents, work.constraints, work.openItems];
    let trimmed = true;
    while (trimmed && estimateTokens(text) > maxTokens) {
      trimmed = false;
      for (const list of lists) {
        if (list.length > 0) {
          list.pop();
          trimmed = true;
          text = formatHandoffPack(work);
          if (estimateTokens(text) <= maxTokens) break;
        }
      }
    }
    while (estimateTokens(text) > maxTokens && (work.currentGoal.length > 0 || work.nextStep.length > 0)) {
      if (work.currentGoal.length >= work.nextStep.length && work.currentGoal.length > 0) {
        work.currentGoal = work.currentGoal.slice(0, Math.floor(work.currentGoal.length / 2));
      } else {
        work.nextStep = work.nextStep.slice(0, Math.floor(work.nextStep.length / 2));
      }
      text = formatHandoffPack(work);
    }
    // Verbatim conventions are never mangled by the budget backstop:
    // when they are present the pack may exceed the soft cap rather
    // than cut user wording mid-sentence.
    if (estimateTokens(text) > maxTokens && !verbatimConventions) {
      text = truncateToBudget(text, maxTokens).content;
    }
  }
  return { ...work, text };
}

/** Checkpoint guidance emitted with a `compact` decision. */
export function buildCheckpointGuidance(input: HandoffInput = {}): string {
  const lines = [
    "Compact in place: write a checkpoint summary and continue in the same part.",
    "Preserve the current goal, key decisions with [#e<id>] anchors, open items, and the next step.",
    "Keep the most recent turns verbatim (host compaction keeps recent tokens); do not invent identifiers, quotes, or numbers.",
  ];
  const goal = stripSenderTags(input.currentGoal ?? "").trim();
  if (goal.length > 0) lines.push(`Current goal: ${goal}`);
  const openItems = collectItemTexts(input.openItems);
  if (openItems.length > 0) lines.push(`Open items: ${openItems.join("; ")}`);
  const nextStep = stripSenderTags(input.nextStep ?? "").trim();
  if (nextStep.length > 0) lines.push(`Next step: ${nextStep}`);
  if (input.verbatimConventions) {
    // User conventions ride the checkpoint byte-for-byte from disk —
    // the summarizer must carry them, never restate them.
    lines.push("", "## 用户约束（原话）", ...formatVerbatimConventions(input.verbatimConventions));
  }
  return lines.join("\n");
}

/** Map the spellings a lightweight steward may answer with to an action. */
export function normalizeStewardModelAction(value: unknown): StewardModelAction | null {
  let raw: unknown = value;
  if (raw != null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    raw = record.action ?? record.decision ?? record.choice ?? null;
  }
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "compact" || normalized === "compact_in_place" || normalized === "checkpoint") {
    return "compact";
  }
  if (
    normalized === "switch" ||
    normalized === "rollover" ||
    normalized === "roll_over" ||
    normalized === "new_part" ||
    normalized === "reset" ||
    normalized === "part"
  ) {
    return "switch";
  }
  return null;
}

function modelResultReason(value: StewardModelResult): string | undefined {
  if (value != null && typeof value === "object") {
    const reason = (value as { reason?: unknown }).reason;
    return typeof reason === "string" && reason.trim().length > 0 ? reason.trim() : undefined;
  }
  return undefined;
}

export class SessionSteward {
  private readonly config: StewardConfig;
  private readonly modelCallback: StewardModelCallback | undefined;
  private readonly db: DatabaseSync | undefined;
  private readonly defaultBotId: string | undefined;
  private readonly defaultSessionId: string | undefined;
  private readonly clock: (() => number) | undefined;
  private lastDecisionAtMs: number | null = null;
  private lastAction: StewardAction | null = null;
  private baseTokensAfterDecision: number | null = null;
  private pendingRolloverFlag = false;

  constructor(options: SessionStewardOptions = {}) {
    this.config = options.config ?? {};
    this.modelCallback = options.modelCallback;
    this.db = options.db;
    this.defaultBotId = options.botId;
    this.defaultSessionId = options.sessionId;
    this.clock = options.now;
    resolveThresholds({}, this.config);
    const cooldown = this.config.cooldownMs ?? STEWARD_DEFAULTS.cooldownMs;
    if (!Number.isFinite(cooldown) || cooldown < 0) {
      throw new RangeError(`Invalid cooldownMs: ${cooldown}`);
    }
    const growth = this.config.recheckGrowthRatio ?? STEWARD_DEFAULTS.recheckGrowthRatio;
    if (!Number.isFinite(growth) || growth <= 0 || growth >= 1) {
      throw new RangeError(`Invalid recheckGrowthRatio (need 0 < ratio < 1): ${growth}`);
    }
    const stale = this.config.staleCompactionThreshold ?? STEWARD_DEFAULTS.staleCompactionThreshold;
    if (!Number.isFinite(stale) || stale < 1) {
      throw new RangeError(`Invalid staleCompactionThreshold: ${stale}`);
    }
    validatePositive(
      this.config.handoffMaxTokens ?? STEWARD_DEFAULTS.handoffMaxTokens,
      "handoffMaxTokens",
    );
  }

  /** Snapshot of the in-memory thrash-protection / deferral state. */
  getState(): {
    lastDecisionAtMs: number | null;
    lastAction: StewardAction | null;
    baseTokens: number | null;
    pendingRollover: boolean;
  } {
    return {
      lastDecisionAtMs: this.lastDecisionAtMs,
      lastAction: this.lastAction,
      baseTokens: this.baseTokensAfterDecision,
      pendingRollover: this.pendingRolloverFlag,
    };
  }

  async decide(input: StewardInput): Promise<StewardDecision> {
    const thresholds = resolveThresholds(input, this.config);
    if (!Number.isFinite(input.contextTokens) || input.contextTokens < 0) {
      throw new RangeError(`Invalid contextTokens: ${input.contextTokens}`);
    }
    const contextTokens = Math.floor(input.contextTokens);
    const now = resolveNowMs(input.now ?? this.clock?.());
    const handoffMaxTokens = validatePositive(
      input.handoffMaxTokens ?? this.config.handoffMaxTokens ?? STEWARD_DEFAULTS.handoffMaxTokens,
      "handoffMaxTokens",
    );

    const botId = input.botId ?? this.defaultBotId;
    let persisted: BotSessionRecord | undefined;
    if (this.db && botId) {
      persisted = ensureBotSession(this.db, {
        botId,
        sessionId: input.sessionId ?? this.defaultSessionId ?? botId,
        now,
      });
    }
    const persistedPending = persisted ? persisted.pending_rollover != null : this.pendingRolloverFlag;
    const persistedPendingCompaction = persisted ? persisted.pending_compaction != null : false;

    const compactionsRaw = input.compactionsInCurrentPart ?? persisted?.compactions ?? 0;
    if (!Number.isFinite(compactionsRaw) || compactionsRaw < 0) {
      throw new RangeError(`Invalid compactionsInCurrentPart: ${compactionsRaw}`);
    }
    const compactionsInCurrentPart = Math.floor(compactionsRaw);
    const staleThreshold =
      this.config.staleCompactionThreshold ?? STEWARD_DEFAULTS.staleCompactionThreshold;

    const openItems = collectItemTexts(input.openItems);
    const turnInProgress = input.turnInProgress ?? false;
    // Listing running agents in a handoff pack does not by itself count as
    // active work — a rollover routinely names agents the next part waits on.
    const hasActiveWork = input.hasActiveWork ?? false;
    const hasUnansweredQuestion = input.hasUnansweredQuestion ?? false;
    const manualSwitch = input.userRequestedSwitch ?? false;
    const completed = input.completed ?? false;
    const hasOpenItems = input.hasOpenItems ?? openItems.length > 0;
    const isStale =
      (input.isStale ?? false) ||
      input.rolloverTrigger === "stale" ||
      compactionsInCurrentPart >= staleThreshold;
    const part = input.part ?? persisted?.part ?? null;
    const epoch = input.epoch ?? persisted?.epoch ?? null;

    const makeDecision = (
      action: StewardAction,
      reason: string,
      source: StewardDecisionSource,
      deterministic: boolean,
      usedModel: boolean,
    ): StewardDecision => {
      const handoffPack =
        action === "switch" ? buildHandoffPack({ ...input, part, epoch }, { maxTokens: handoffMaxTokens }) : null;
      const checkpointGuidance = action === "compact" ? buildCheckpointGuidance(input) : null;
      return {
        action,
        reason,
        source,
        deterministic,
        usedModel,
        contextTokens,
        usableTokens: thresholds.usableTokens,
        softThresholdTokens: thresholds.softThresholdTokens,
        hardCeilingTokens: thresholds.hardCeilingTokens,
        decidedAtMs: now,
        appliedAtMs: null,
        persisted: false,
        handoffPack,
        handoff: handoffPack?.text ?? null,
        checkpointGuidance,
        compaction: action === "compact" ? { instructions: checkpointGuidance ?? "", reason } : null,
      };
    };

    // QA4: a manual switch mid-turn is deferred, never executed mid-turn.
    // Persist pending_rollover=1 now; it fires at the next turn boundary.
    if (manualSwitch && turnInProgress) {
      this.pendingRolloverFlag = true;
      if (this.db && botId) {
        setPendingRollover(this.db, botId, "1", now);
      }
      if (contextTokens >= thresholds.hardCeilingTokens) {
        return makeDecision(
          "compact",
          `Manual switch requested mid-turn but context ${contextTokens} reached the hard ceiling ${thresholds.hardCeilingTokens}; compact now, rollover deferred to the turn boundary`,
          "hard-ceiling",
          true,
          false,
        );
      }
      return makeDecision(
        "none",
        "Manual switch requested mid-turn; deferred via pending_rollover until the turn boundary",
        "pending-rollover",
        true,
        false,
      );
    }
    if (manualSwitch) {
      return makeDecision("switch", "User explicitly requested a new part", "manual", true, false);
    }
    if (persistedPending && !turnInProgress) {
      // PR #14 §4.3: only a rollover persisted as `"1"` (a manual switch
      // requested while a turn was actually in progress — see the
      // mid-turn branch above, and the in-memory flag when no DB tracks
      // it) is a mid-turn rollover. An idle manual rollover persisted
      // with its plain reason (`manual`) and trigger deferrals
      // (`idle_boundary`/`model_switch`) execute at the idle boundary
      // and must say so, never "mid-turn".
      const pendingReason = persisted?.pending_rollover ?? null;
      const fromMidTurn = pendingReason === "1" || (pendingReason === null && this.pendingRolloverFlag);
      return makeDecision(
        "switch",
        fromMidTurn
          ? "Pending rollover from a mid-turn manual switch; executing at the turn boundary"
          : pendingReason === "manual"
            ? "Pending manual rollover; executing at the turn boundary"
            : `Pending rollover (${pendingReason}); executing at the turn boundary`,
        "pending-rollover",
        true,
        false,
      );
    }
    if (persistedPendingCompaction && !turnInProgress) {
      return makeDecision(
        "compact",
        "Pending compaction recorded by the idle sweep; executing at the turn boundary",
        "pending-compaction",
        true,
        false,
      );
    }

    // Structured triggers (PR-13): idle past the boundary threshold or
    // a model switch roll over deterministically at a turn boundary,
    // and defer via pending_rollover while a turn is in progress —
    // exactly like a manual switch, never mid-turn.
    const trigger = input.rolloverTrigger;
    if (trigger === "idle_boundary" || trigger === "model_switch") {
      if (turnInProgress) {
        this.pendingRolloverFlag = true;
        if (this.db && botId) {
          setPendingRollover(this.db, botId, trigger, now);
        }
        if (contextTokens >= thresholds.hardCeilingTokens) {
          return makeDecision(
            "compact",
            `${trigger} requested mid-turn but context ${contextTokens} reached the hard ceiling ${thresholds.hardCeilingTokens}; compact now, rollover deferred to the turn boundary`,
            "hard-ceiling",
            true,
            false,
          );
        }
        return makeDecision(
          "none",
          `${trigger} requested mid-turn; deferred via pending_rollover until the turn boundary`,
          "pending-rollover",
          true,
          false,
        );
      }
      return makeDecision(
        "switch",
        trigger === "idle_boundary"
          ? "idle_boundary: bot session idle past the rollover threshold; roll over to a new part"
          : "model_switch: bot model changed; roll over to a new part under the new model",
        "manual",
        true,
        false,
      );
    }

    if (contextTokens < thresholds.softThresholdTokens) {
      return makeDecision(
        "none",
        `Context ${contextTokens} is below the soft threshold ${thresholds.softThresholdTokens} (0.8 * ${thresholds.usableTokens})`,
        "below-threshold",
        true,
        false,
      );
    }

    if (contextTokens >= thresholds.hardCeilingTokens) {
      if (turnInProgress || hasActiveWork || hasUnansweredQuestion || hasOpenItems) {
        return makeDecision(
          "compact",
          `Context ${contextTokens} reached the hard ceiling ${thresholds.hardCeilingTokens} (0.95 * ${thresholds.usableTokens}) with work still in flight; compact in place`,
          "hard-ceiling",
          true,
          false,
        );
      }
      return makeDecision(
        "switch",
        `Context ${contextTokens} reached the hard ceiling ${thresholds.hardCeilingTokens} (0.95 * ${thresholds.usableTokens}) at a turn boundary; roll over to a new part`,
        "hard-ceiling",
        true,
        false,
      );
    }

    // Gray zone [soft, hard): recheck gate + cooldown first.
    const cooldownMs = input.cooldownMs ?? this.config.cooldownMs ?? STEWARD_DEFAULTS.cooldownMs;
    const growthRatio = this.config.recheckGrowthRatio ?? STEWARD_DEFAULTS.recheckGrowthRatio;
    const growthNeeded = Math.ceil(thresholds.softThresholdTokens * growthRatio);
    const effectiveBase =
      input.baseTokens ??
      this.baseTokensAfterDecision ??
      (persisted && persisted.base_tokens > 0 ? persisted.base_tokens : undefined);
    const lastDecisionAt = this.lastDecisionAtMs ?? input.lastDecisionAtMs ?? null;
    const growthAchieved =
      effectiveBase != null && effectiveBase > 0 && contextTokens >= effectiveBase + growthNeeded;
    if (effectiveBase != null && effectiveBase > 0 && !growthAchieved) {
      return makeDecision(
        "none",
        `Recheck gate: context must grow by ${growthNeeded} tokens past ${effectiveBase} before the steward decides again`,
        "recheck-gate",
        true,
        false,
      );
    }
    if (lastDecisionAt != null && now - lastDecisionAt < cooldownMs && !growthAchieved) {
      return makeDecision(
        "none",
        `Cooldown: last steward action was ${Math.max(0, now - lastDecisionAt)}ms ago (< ${cooldownMs}ms)`,
        "cooldown",
        true,
        false,
      );
    }

    if (turnInProgress) {
      return makeDecision(
        "compact",
        "Turn still in progress past the soft threshold; compact in place and preserve the turn",
        "deterministic",
        true,
        false,
      );
    }
    if (hasActiveWork || hasUnansweredQuestion) {
      return makeDecision(
        "compact",
        "Work is still in flight (running agents or an unanswered question); compact in place",
        "deterministic",
        true,
        false,
      );
    }
    if (hasOpenItems) {
      return makeDecision("compact", "Open items remain unfinished; compact in place", "deterministic", true, false);
    }
    if (completed) {
      return makeDecision(
        "switch",
        "Latest work is delivered with no open items; roll over to a new part",
        "deterministic",
        true,
        false,
      );
    }
    if (isStale) {
      return makeDecision(
        "switch",
        `Part is stale (${compactionsInCurrentPart} compactions, threshold ${staleThreshold}); roll over to a new part`,
        "deterministic",
        true,
        false,
      );
    }

    // Ambiguous gray zone: the one place the steward model is consulted.
    if (this.modelCallback) {
      let fallbackReason = "Steward model returned an unusable action; idle default applies";
      try {
        const result = await this.modelCallback({
          contextTokens,
          usableTokens: thresholds.usableTokens,
          softThresholdTokens: thresholds.softThresholdTokens,
          hardCeilingTokens: thresholds.hardCeilingTokens,
          turnInProgress,
          hasActiveWork,
          hasUnansweredQuestion,
          hasOpenItems,
          completed,
          isStale,
          compactionsInCurrentPart,
          part,
          epoch,
          recentMessages: input.recentMessages,
          recentContext: input.recentContext,
        });
        const action = normalizeStewardModelAction(result);
        if (action) {
          return makeDecision(
            action,
            modelResultReason(result) ?? `Steward model chose ${action}`,
            "steward-model",
            false,
            true,
          );
        }
      } catch (error) {
        fallbackReason = `Steward model failed (${error instanceof Error ? error.message : String(error)}); idle default applies`;
      }
      return makeDecision("switch", fallbackReason, "fallback", false, true);
    }
    return makeDecision("switch", "No steward model configured; idle default applies", "fallback", false, false);
  }

  /**
   * Persist a decision and arm thrash protection. `compact` records a
   * compaction (epoch + 1); `switch` atomically advances part + epoch
   * (clearing pending_rollover) and stores the handoff pack on the closed
   * part. Without a database this only updates in-memory state.
   */
  applyDecision(decision: StewardDecision, options: ApplyStewardDecisionOptions = {}): StewardDecision {
    if (decision.action === "none") return decision;
    const now = resolveNowMs(options.now ?? decision.decidedAtMs);
    const botId = options.botId ?? this.defaultBotId;
    let persisted = false;
    if (this.db) {
      if (!botId) throw new Error("botId is required to persist a steward decision");
      const sessionId = options.sessionId ?? this.defaultSessionId ?? botId;
      ensureBotSession(this.db, { botId, sessionId, now });
      if (decision.action === "compact") {
        recordCompaction(this.db, botId, { baseTokens: options.tokensAfter ?? null, now });
      } else {
        advancePart(this.db, botId, {
          reason: options.reason ?? decision.reason,
          handoff: options.handoff ?? decision.handoffPack?.text ?? decision.handoff ?? null,
          episodeId: options.episodeId ?? null,
          endEntry: options.endEntry ?? null,
          startEntry: options.startEntry ?? null,
          // New part's base: the post-reset context size (handoff pack
          // estimate when the caller measured it as `tokensAfter`).
          ...(options.tokensAfter != null ? { baseTokens: options.tokensAfter } : {}),
          sessionId,
          now,
        });
      }
      persisted = true;
    }
    this.lastDecisionAtMs = now;
    this.lastAction = decision.action;
    this.baseTokensAfterDecision = decision.action === "compact" ? (options.tokensAfter ?? null) : null;
    if (decision.action === "switch") this.pendingRolloverFlag = false;
    return { ...decision, appliedAtMs: now, persisted };
  }

  async decideAndApply(
    input: StewardInput,
    options: ApplyStewardDecisionOptions = {},
  ): Promise<StewardDecision> {
    const decision = await this.decide(input);
    return this.applyDecision(decision, {
      ...options,
      botId: options.botId ?? input.botId,
      sessionId: options.sessionId ?? input.sessionId,
    });
  }
}

/**
 * One-shot decision with an ephemeral steward. Cooldown/gate state can be
 * seeded via `lastDecisionAtMs` / `baseTokens`; for stateful protection
 * across calls, keep a SessionSteward instance.
 */
export async function decideSteward(
  input: StewardInput,
  options: SessionStewardOptions = {},
): Promise<StewardDecision> {
  return new SessionSteward(options).decide(input);
}
