import type { DatabaseSync } from "node:sqlite";
import {
  advancePart,
  ensureBotSession,
  recordCompaction,
  type BotSessionRecord,
} from "./schema.ts";

/**
 * Deterministic-first Session Steward (Session RFC).
 *
 * Lines are derived from the usable context budget U:
 *   soft threshold  = 0.8  * U   (check line; the gray zone starts here)
 *   hard ceiling    = 0.95 * U   (must act before the next step)
 *
 * Below the soft line the answer is always `none`. At or above the hard
 * ceiling the answer is always deterministic. Only inside the gray zone
 * [soft, hard) — and only when no deterministic signal (active work, an
 * in-flight turn, unanswered questions, finished work, staleness) settles
 * the question — is the injected lightweight steward callback consulted.
 * A cooldown plus the RFC's C/4 recheck growth gate suppress repeat
 * decisions so a near-threshold context cannot thrash compact/switch.
 */

export type StewardAction = "none" | "compact" | "switch";
export type StewardModelAction = "compact" | "switch";
export type StewardDecisionSource =
  | "manual"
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
} as const;

export interface StewardConfig {
  /** Usable context budget U in tokens. Takes precedence over windowTokens. */
  usableTokens?: number | undefined;
  /** Alias for usableTokens. */
  contextBudgetTokens?: number | undefined;
  /** Alias for usableTokens. */
  budgetTokens?: number | undefined;
  /** Model window W; U = max(W - reserveTokens, W / 2) when no usable value is given. */
  windowTokens?: number | undefined;
  reserveTokens?: number | undefined;
  /** Soft/check ratio of U. Default 0.8. */
  softThresholdRatio?: number | undefined;
  /** Alias for softThresholdRatio (DS-Bot checkRatio). */
  checkRatio?: number | undefined;
  /** Hard ceiling ratio of U. Default 0.95. */
  hardCeilingRatio?: number | undefined;
  /** Alias for hardCeilingRatio. */
  hardRatio?: number | undefined;
  /** Minimum ms between two non-none decisions. Default 60_000. */
  cooldownMs?: number | undefined;
  /** Alias for cooldownMs. */
  debounceMs?: number | undefined;
  /** Growth (as a ratio of the soft line) required before re-deciding. Default 0.25. */
  recheckGrowthRatio?: number | undefined;
  /** Compactions in the current part at which the part counts as stale. Default 2. */
  staleCompactionThreshold?: number | undefined;
  /** Alias for staleCompactionThreshold. */
  staleAfterCompactions?: number | undefined;
}

export interface StewardThresholds {
  usableTokens: number;
  /** U, under the RFC name. */
  budgetTokens: number;
  softThresholdTokens: number;
  /** Alias of softThresholdTokens (the check line C). */
  checkTokens: number;
  hardCeilingTokens: number;
}

export interface HandoffDecision {
  text: string;
  eventId: number | null;
}

export type HandoffDecisionInput =
  | string
  | {
      text?: string | undefined;
      title?: string | undefined;
      summary?: string | undefined;
      eventId?: number | null | undefined;
      anchor?: number | null | undefined;
    };

export type HandoffItemInput =
  | string
  | {
      text?: string | undefined;
      title?: string | undefined;
      summary?: string | undefined;
    };

export type RunningAgentInput =
  | string
  | {
      id?: string | undefined;
      execId?: string | undefined;
      exec_id?: string | undefined;
      label?: string | undefined;
      name?: string | undefined;
      role?: string | undefined;
      status?: string | undefined;
      eventId?: number | null | undefined;
      briefEvent?: number | null | undefined;
      brief_event?: number | null | undefined;
    };

export interface RunningAgent {
  id: string | null;
  label: string;
  status: string | null;
  eventId: number | null;
  text: string;
}

export interface HandoffPack {
  part: number | null;
  epoch: number | null;
  currentGoal: string;
  keyDecisions: HandoffDecision[];
  constraints: string[];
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
  goal?: string | undefined;
  keyDecisions?: HandoffDecisionInput[] | undefined;
  decisions?: HandoffDecisionInput[] | undefined;
  constraints?: HandoffItemInput[] | undefined;
  userConstraints?: HandoffItemInput[] | undefined;
  openItems?: HandoffItemInput[] | undefined;
  unfinished?: HandoffItemInput[] | undefined;
  nextStep?: string | undefined;
  evidenceAnchors?: number[] | undefined;
  anchors?: number[] | undefined;
  runningAgents?: RunningAgentInput[] | undefined;
  runningAgentDetails?: RunningAgentInput[] | undefined;
  activeAgents?: RunningAgentInput[] | undefined;
}

export interface StewardInput extends HandoffInput {
  /** Current context size in tokens. Canonical token-count field. */
  contextTokens?: number | undefined;
  /** Aliases for contextTokens. */
  tokenCount?: number | undefined;
  tokens?: number | undefined;
  contextSize?: number | undefined;
  /** Per-call overrides for the budget lines. */
  usableTokens?: number | undefined;
  contextBudgetTokens?: number | undefined;
  budgetTokens?: number | undefined;
  windowTokens?: number | undefined;
  reserveTokens?: number | undefined;
  softThresholdRatio?: number | undefined;
  checkRatio?: number | undefined;
  hardCeilingRatio?: number | undefined;
  hardRatio?: number | undefined;
  cooldownMs?: number | undefined;
  debounceMs?: number | undefined;
  // Deterministic signals.
  turnInProgress?: boolean | undefined;
  midTurn?: boolean | undefined;
  inProgress?: boolean | undefined;
  hasActiveWork?: boolean | undefined;
  activeWork?: boolean | undefined;
  awaitingAgent?: boolean | undefined;
  waitingForAgent?: boolean | undefined;
  hasRunningAgents?: boolean | undefined;
  hasUnansweredQuestion?: boolean | undefined;
  unansweredQuestion?: boolean | undefined;
  hasOpenItems?: boolean | undefined;
  completed?: boolean | undefined;
  taskCompleted?: boolean | undefined;
  turnCompleted?: boolean | undefined;
  isComplete?: boolean | undefined;
  userRequestedSwitch?: boolean | undefined;
  manualSwitch?: boolean | undefined;
  requestedSwitch?: boolean | undefined;
  isStale?: boolean | undefined;
  stale?: boolean | undefined;
  idleStale?: boolean | undefined;
  compactionsInCurrentPart?: number | undefined;
  compactions?: number | undefined;
  compactionCount?: number | undefined;
  staleCompactionThreshold?: number | undefined;
  // Bookkeeping used to seed an ephemeral steward / the recheck gate.
  now?: number | undefined;
  nowMs?: number | undefined;
  lastDecisionAtMs?: number | undefined;
  lastDecisionAt?: number | undefined;
  lastHandledTokens?: number | undefined;
  baseTokens?: number | undefined;
  botId?: string | undefined;
  sessionId?: string | undefined;
  // Passed through to the steward model verbatim when present.
  recentMessages?: string[] | undefined;
  recentContext?: string | undefined;
}

/** Alias kept for callers that prefer "context" wording. */
export type StewardContext = StewardInput;
/** Alias kept for callers that prefer "decision input" wording. */
export type StewardDecisionInput = StewardInput;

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

/**
 * What a steward model may return: an action string (normalized by
 * normalizeStewardModelAction; unrecognized strings fall back safely) or
 * an object carrying action/decision plus an optional reason.
 */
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
  /** Same value as action, for callers that read `decision`. */
  decision: StewardAction;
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
  /** Alias of checkpointGuidance for compact, rollover instruction for switch. */
  guidance: string | null;
  compaction: StewardCompactionGuidance | null;
}

export interface SessionStewardOptions {
  config?: StewardConfig | undefined;
  stewardConfig?: StewardConfig | undefined;
  modelCallback?: StewardModelCallback | undefined;
  /** Alias for modelCallback. */
  stewardCallback?: StewardModelCallback | undefined;
  /** Alias for modelCallback. */
  callback?: StewardModelCallback | undefined;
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
  /** Alias for tokensAfter. */
  baseTokens?: number | undefined;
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
  usableOrInput: number | StewardConfig | StewardInput = {},
  config: StewardConfig = {},
): StewardThresholds {
  const input: StewardInput =
    typeof usableOrInput === "number" ? { usableTokens: usableOrInput } : usableOrInput;
  return resolveThresholds(input, config);
}

function firstDefined<T>(...values: Array<T | undefined>): T | undefined {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

function pickBool(...values: Array<boolean | undefined>): boolean | undefined {
  return firstDefined(...values);
}

function validatePositive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
  return value;
}

function validateNonNegativeInt(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid ${label}: ${value}`);
  }
  return Math.floor(value);
}

function resolveThresholds(input: StewardInput, config: StewardConfig): StewardThresholds {
  const inputUsable = firstDefined(input.usableTokens, input.contextBudgetTokens, input.budgetTokens);
  const configUsable = firstDefined(config.usableTokens, config.contextBudgetTokens, config.budgetTokens);
  let usable: number;
  if (inputUsable != null) {
    usable = validatePositive(inputUsable, "usableTokens");
  } else if (input.windowTokens != null) {
    usable = usableTokensFromWindow(
      input.windowTokens,
      firstDefined(input.reserveTokens, config.reserveTokens) ?? STEWARD_DEFAULTS.reserveTokens,
    );
  } else if (configUsable != null) {
    usable = validatePositive(configUsable, "usableTokens");
  } else if (config.windowTokens != null) {
    usable = usableTokensFromWindow(
      config.windowTokens,
      config.reserveTokens ?? STEWARD_DEFAULTS.reserveTokens,
    );
  } else {
    usable = usableTokensFromWindow(STEWARD_DEFAULTS.windowTokens, STEWARD_DEFAULTS.reserveTokens);
  }

  const softRatio =
    firstDefined(input.softThresholdRatio, input.checkRatio, config.softThresholdRatio, config.checkRatio) ??
    STEWARD_DEFAULTS.softThresholdRatio;
  const hardRatio =
    firstDefined(input.hardCeilingRatio, input.hardRatio, config.hardCeilingRatio, config.hardRatio) ??
    STEWARD_DEFAULTS.hardCeilingRatio;
  if (!Number.isFinite(softRatio) || softRatio <= 0 || softRatio >= 1) {
    throw new RangeError(`Invalid soft threshold ratio (need 0 < ratio < 1): ${softRatio}`);
  }
  if (!Number.isFinite(hardRatio) || hardRatio <= softRatio || hardRatio > 1) {
    throw new RangeError(
      `Invalid hard ceiling ratio (need soft < ratio <= 1): ${hardRatio}`,
    );
  }

  const softThresholdTokens = Math.floor(usable * softRatio);
  const hardCeilingTokens = Math.floor(usable * hardRatio);
  return {
    usableTokens: usable,
    budgetTokens: usable,
    softThresholdTokens,
    checkTokens: softThresholdTokens,
    hardCeilingTokens,
  };
}

function resolveContextTokens(input: StewardInput): number {
  const value = firstDefined(input.contextTokens, input.tokenCount, input.tokens, input.contextSize);
  if (value == null) {
    throw new TypeError("Steward input requires contextTokens (current context size in tokens)");
  }
  return validateNonNegativeInt(value, "contextTokens");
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
    if (typeof item === "string") {
      if (item.trim().length > 0) out.push(item.trim());
      continue;
    }
    const text = (item.text ?? item.title ?? item.summary ?? "").trim();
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
      if (item.trim().length > 0) out.push({ text: item.trim(), eventId: null });
      continue;
    }
    const text = (item.text ?? item.title ?? item.summary ?? "").trim();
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
    const id = item.execId ?? item.exec_id ?? item.id ?? null;
    const label = id ?? item.label ?? item.name ?? "agent";
    const eventId = item.eventId ?? item.briefEvent ?? item.brief_event ?? null;
    const parts: string[] = [label];
    if (item.role) parts.push(item.role);
    if (item.status) parts.push(item.status);
    if (eventId != null && Number.isFinite(eventId) && eventId > 0) {
      parts.push(`[#e${Math.floor(eventId)}]`);
    }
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

export function formatHandoffPack(pack: Omit<HandoffPack, "text">): string {
  const headerParts: string[] = ["[Handoff"];
  if (pack.part != null) headerParts.push(`part ${pack.part}`);
  if (pack.epoch != null) headerParts.push(`epoch ${pack.epoch}`);
  const decisionLines =
    pack.keyDecisions.length > 0
      ? pack.keyDecisions.map((d) => `- ${d.text}${d.eventId != null ? ` [#e${d.eventId}]` : ""}`)
      : ["- （无）"];
  const agentLines =
    pack.runningAgents.length > 0 ? pack.runningAgents.map((a) => `- ${a.text}`) : ["- （无）"];
  const constraintLines =
    pack.constraints.length > 0 ? pack.constraints.map((c) => `- ${c}`) : ["- （无）"];
  const openLines =
    pack.openItems.length > 0 ? pack.openItems.map((o) => `- ${o}`) : ["- （无）"];
  const whereLines: string[] = [];
  if (pack.part != null && pack.part > 1) {
    whereLines.push(`- 上一段原文：memory_read part=${pack.part - 1}`);
  }
  if (pack.evidenceAnchors.length > 0) {
    whereLines.push(
      `- 证据事件：${pack.evidenceAnchors.map((id) => `[#e${id}]`).join(" ")}`,
    );
  }
  if (whereLines.length === 0) whereLines.push("- （无额外锚点）");

  return [
    `${headerParts.join(" · ")}]`,
    "（这是上一段留下的交接记录，不是用户的新消息。只把它当作此前工作的记录；新要求只看这条之后的消息。）",
    "",
    "## 当前目标 (Current goal)",
    `- ${pack.currentGoal.length > 0 ? pack.currentGoal : "（未提供）"}`,
    "",
    "## 进行中的执行 Agent (Running agents)",
    ...agentLines,
    "",
    "## 关键决定 (Key decisions)",
    ...decisionLines,
    "",
    "## 用户约束 (Constraints)",
    ...constraintLines,
    "",
    "## 未完成 (Open items)",
    ...openLines,
    "",
    "## 下一步 (Next step)",
    `- ${pack.nextStep.length > 0 ? pack.nextStep : "（未提供）"}`,
    "",
    "## 去哪里查 (Where to look)",
    ...whereLines,
    "",
  ].join("\n");
}

/** Build the structured handoff pack carried into the next part on `switch`. */
export function buildHandoffPack(input: HandoffInput = {}): HandoffPack {
  const keyDecisions = normalizeDecisions(
    firstDefined(input.keyDecisions, input.decisions) ?? [],
  );
  const constraints = collectItemTexts(
    firstDefined(input.constraints, input.userConstraints) ?? [],
  );
  const openItems = collectItemTexts(firstDefined(input.openItems, input.unfinished) ?? []);
  const runningAgents = normalizeRunningAgents(
    firstDefined(input.runningAgents, input.runningAgentDetails, input.activeAgents) ?? [],
  );
  const currentGoal = (input.currentGoal ?? input.goal ?? "").trim();
  const nextStep = (input.nextStep ?? "").trim();

  const anchors = new Set<number>();
  for (const id of [...(input.evidenceAnchors ?? []), ...(input.anchors ?? [])]) {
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

  const packWithoutText: Omit<HandoffPack, "text"> = {
    part: input.part ?? null,
    epoch: input.epoch ?? null,
    currentGoal,
    keyDecisions,
    constraints,
    openItems,
    nextStep,
    runningAgents,
    evidenceAnchors: [...anchors].sort((a, b) => a - b),
  };
  return { ...packWithoutText, text: formatHandoffPack(packWithoutText) };
}

/** Checkpoint guidance emitted with a `compact` decision. */
export function buildCheckpointGuidance(input: StewardInput | HandoffInput = {}): string {
  const goal = (("currentGoal" in input ? input.currentGoal : undefined) ?? input.goal ?? "").trim();
  const lines = [
    "Compact in place: write a checkpoint summary and continue in the same part.",
    "Preserve the current goal, key decisions with [#e<id>] anchors, open items, and the next step.",
    "Keep the most recent turns verbatim (host compaction keeps recent tokens); do not invent identifiers, quotes, or numbers.",
  ];
  if (goal.length > 0) lines.push(`Current goal: ${goal}`);
  const openItems = collectItemTexts(input.openItems ?? []);
  if (openItems.length > 0) lines.push(`Open items: ${openItems.join("; ")}`);
  const nextStep = (input.nextStep ?? "").trim();
  if (nextStep.length > 0) lines.push(`Next step: ${nextStep}`);
  return lines.join("\n");
}

/** Map the many spellings a lightweight steward may answer with to an action. */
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

  constructor(options: SessionStewardOptions = {}) {
    this.config = options.config ?? options.stewardConfig ?? {};
    this.modelCallback = options.modelCallback ?? options.stewardCallback ?? options.callback;
    this.db = options.db;
    this.defaultBotId = options.botId;
    this.defaultSessionId = options.sessionId;
    this.clock = options.now;
    // Fail fast on a misconfigured budget instead of at first decision time.
    resolveThresholds({}, this.config);
    const cooldown =
      firstDefined(this.config.cooldownMs, this.config.debounceMs) ?? STEWARD_DEFAULTS.cooldownMs;
    if (!Number.isFinite(cooldown) || cooldown < 0) {
      throw new RangeError(`Invalid cooldownMs: ${cooldown}`);
    }
    const growth = this.config.recheckGrowthRatio ?? STEWARD_DEFAULTS.recheckGrowthRatio;
    if (!Number.isFinite(growth) || growth <= 0 || growth >= 1) {
      throw new RangeError(`Invalid recheckGrowthRatio (need 0 < ratio < 1): ${growth}`);
    }
  }

  getThresholds(input: Pick<StewardInput, "usableTokens" | "contextBudgetTokens" | "budgetTokens" | "windowTokens" | "reserveTokens" | "softThresholdRatio" | "checkRatio" | "hardCeilingRatio" | "hardRatio"> = {}): StewardThresholds {
    return resolveThresholds(input, this.config);
  }

  /** Snapshot of the in-memory thrash-protection state. */
  getState(): { lastDecisionAtMs: number | null; lastAction: StewardAction | null; baseTokens: number | null } {
    return {
      lastDecisionAtMs: this.lastDecisionAtMs,
      lastAction: this.lastAction,
      baseTokens: this.baseTokensAfterDecision,
    };
  }

  async decide(input: StewardInput = {}): Promise<StewardDecision> {
    const thresholds = resolveThresholds(input, this.config);
    const contextTokens = resolveContextTokens(input);
    const now = resolveNowMs(
      firstDefined(input.now, input.nowMs) ?? this.clock?.(),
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

    const compactionsRaw =
      firstDefined(
        input.compactionsInCurrentPart,
        input.compactions,
        input.compactionCount,
      ) ?? persisted?.compactions ?? 0;
    const compactionsInCurrentPart = validateNonNegativeInt(
      compactionsRaw,
      "compactionsInCurrentPart",
    );
    const staleThreshold =
      firstDefined(
        input.staleCompactionThreshold,
        this.config.staleCompactionThreshold,
        this.config.staleAfterCompactions,
      ) ?? STEWARD_DEFAULTS.staleCompactionThreshold;
    if (!Number.isFinite(staleThreshold) || staleThreshold < 1) {
      throw new RangeError(`Invalid staleCompactionThreshold: ${staleThreshold}`);
    }

    const openItems = collectItemTexts(input.openItems ?? []);
    const turnInProgress =
      pickBool(input.turnInProgress, input.midTurn, input.inProgress) ?? false;
    // Note: merely listing running agents for the handoff pack does not
    // count as active work — a rollover pack routinely names agents the
    // next part keeps waiting on. Only explicit signals force compaction.
    const hasActiveWork =
      pickBool(
        input.hasActiveWork,
        input.activeWork,
        input.awaitingAgent,
        input.waitingForAgent,
        input.hasRunningAgents,
      ) ?? false;
    const hasUnansweredQuestion =
      pickBool(input.hasUnansweredQuestion, input.unansweredQuestion) ?? false;
    const manualSwitch =
      pickBool(input.userRequestedSwitch, input.manualSwitch, input.requestedSwitch) ?? false;
    const completed =
      pickBool(input.completed, input.taskCompleted, input.turnCompleted, input.isComplete) ??
      false;
    const hasOpenItems =
      pickBool(input.hasOpenItems) ?? (input.openItems != null ? openItems.length > 0 : false);
    const isStale =
      (pickBool(input.isStale, input.stale, input.idleStale) ?? false) ||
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
        action === "switch" ? buildHandoffPack({ ...input, part, epoch }) : null;
      const checkpointGuidance = action === "compact" ? buildCheckpointGuidance(input) : null;
      return {
        action,
        decision: action,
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
        guidance:
          checkpointGuidance ??
          (action === "switch"
            ? "Roll over to a new part: reset with the handoff pack as the first message of the new part."
            : null),
        compaction:
          action === "compact" ? { instructions: checkpointGuidance ?? "", reason } : null,
      };
    };

    if (manualSwitch) {
      return makeDecision(
        "switch",
        "User explicitly requested a new part",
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

    // Gray zone: [soft, hard). Deterministic signals first, model last.
    const cooldownMs =
      firstDefined(
        input.cooldownMs,
        input.debounceMs,
        this.config.cooldownMs,
        this.config.debounceMs,
      ) ?? STEWARD_DEFAULTS.cooldownMs;
    const growthRatio = this.config.recheckGrowthRatio ?? STEWARD_DEFAULTS.recheckGrowthRatio;
    const growthNeeded = Math.ceil(thresholds.softThresholdTokens * growthRatio);
    const effectiveBase =
      firstDefined(input.lastHandledTokens, input.baseTokens) ??
      this.baseTokensAfterDecision ??
      (persisted && persisted.base_tokens > 0 ? persisted.base_tokens : undefined);
    const lastDecisionAt =
      this.lastDecisionAtMs ??
      firstDefined(input.lastDecisionAtMs, input.lastDecisionAt) ??
      null;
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
      return makeDecision(
        "compact",
        "Open items remain unfinished; compact in place",
        "deterministic",
        true,
        false,
      );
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

    // Ambiguous gray zone: the one place the lightweight model is consulted.
    let fallbackReason = "No steward model configured; idle default applies";
    if (this.modelCallback) {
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
        fallbackReason = "Steward model returned an unusable action; idle default applies";
      } catch (error) {
        fallbackReason = `Steward model failed (${error instanceof Error ? error.message : String(error)}); idle default applies`;
      }
      const fallbackAction: StewardModelAction =
        turnInProgress || hasActiveWork || hasUnansweredQuestion ? "compact" : "switch";
      return makeDecision(fallbackAction, fallbackReason, "fallback", false, this.modelCallback != null);
    }
    return makeDecision("switch", fallbackReason, "fallback", false, false);
  }

  /**
   * Persist a decision and arm thrash protection. `compact` records a
   * compaction (epoch + 1); `switch` atomically advances part + epoch and
   * stores the handoff pack on the closed part. Without a database this
   * only updates the in-memory cooldown/gate state.
   */
  applyDecision(
    decision: StewardDecision,
    options: ApplyStewardDecisionOptions = {},
  ): StewardDecision {
    if (decision.action === "none") return decision;
    const now = resolveNowMs(options.now ?? decision.decidedAtMs);
    const botId = options.botId ?? this.defaultBotId;
    let persisted = false;
    if (this.db) {
      if (!botId) {
        throw new Error("botId is required to persist a steward decision");
      }
      const sessionId = options.sessionId ?? this.defaultSessionId ?? botId;
      ensureBotSession(this.db, { botId, sessionId, now });
      if (decision.action === "compact") {
        recordCompaction(this.db, botId, {
          baseTokens: options.tokensAfter ?? options.baseTokens ?? null,
          now,
        });
      } else {
        advancePart(this.db, botId, {
          reason: options.reason ?? decision.reason,
          handoff: options.handoff ?? decision.handoffPack?.text ?? decision.handoff ?? null,
          episodeId: options.episodeId ?? null,
          endEntry: options.endEntry ?? null,
          startEntry: options.startEntry ?? null,
          sessionId,
          now,
        });
      }
      persisted = true;
    }
    this.lastDecisionAtMs = now;
    this.lastAction = decision.action;
    this.baseTokensAfterDecision =
      decision.action === "compact"
        ? (options.tokensAfter ?? options.baseTokens ?? null)
        : null;
    return { ...decision, appliedAtMs: now, persisted };
  }

  async decideAndApply(
    input: StewardInput = {},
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

/** Create a SessionSteward. */
export function createSessionSteward(options: SessionStewardOptions = {}): SessionSteward {
  return new SessionSteward(options);
}

/**
 * One-shot decision with an ephemeral steward. Cooldown/gate state can be
 * seeded through the input (`lastDecisionAtMs`, `lastHandledTokens` /
 * `baseTokens`); for stateful protection across calls, keep a
 * SessionSteward instance (see createSessionSteward).
 */
export async function decideSteward(
  input: StewardInput = {},
  options: SessionStewardOptions = {},
): Promise<StewardDecision> {
  return new SessionSteward(options).decide(input);
}
