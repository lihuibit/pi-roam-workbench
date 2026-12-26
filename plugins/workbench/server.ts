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
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, rmdirSync, statSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import {
  DEFAULT_CHAT_SEGMENT_IDLE_MS,
  MAX_COGNITION_HISTORY,
  detectConversationLanguage,
  hasConversationLanguageSignal,
  STEWARD_DEFAULTS,
  estimateTokens,
  extractCognitionBullets,
  openMemory,
  stripSenderTags,
  usableTokensFromWindow,
  type BotIdentityInfo,
  type BotSessionRecord,
  type ChatSegmentModelCaller,
  type ChatSegmentModelInput,
  type DelegationRecord,
  type DelegationRole,
  type DelegationStatus,
  type DelegationTerminalStatus,
  type EpisodeRecord,
  type ListEpisodesInput,
  type Memory,
  type MemoryQueryInput,
  type MemoryReadInput,
  type MemorySearchInput,
  type ReflectionModelCaller,
  type ReflectionModelInput,
  type ReflectionModelOutput,
  type SessionSteward,
  type StewardAction,
  type StewardDecision,
  type StewardInput,
  type StewardModelCallback,
  type ProhibitionVerdict,
  type ToolProhibitionInvocation,
  type VerbatimConventions,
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
  type CaptureBotEventsInput,
  type CaptureBotEventsResult,
  type CheckDelegationInput,
  type CheckDelegationResult,
  type CompleteCompactionInput,
  type CompleteRolloverInput,
  type EpisodeEventsView,
  type EpisodeTimelineEntry,
  type EpisodeTimelineView,
  type DelegateToAgentInput,
  type DelegationResult,
  type DelegationView,
  type MemoryBookmarkInput,
  type MemoryBookmarkResult,
  type MemoryToolInput,
  type MemoryToolName,
  type ReflectionStatusView,
  type ResolvePendingCheckInput,
  type ResolvePendingCheckResult,
  type SaveCognitionResult,
  WorkbenchBridgeContract,
  type MarkStewardOperationExecutedInput,
  type MemoryToolResult,
  type ReleaseStewardOperationInput,
  type RecordPartStartEntryInput,
  type RenderedBotContext,
  type ReportContextUsageInput,
  type ResolvedBot,
  type StewardOperationClaim,
  type StewardOperationClaimInput,
  type WorkbenchBridge,
  type WorkbenchBridgeCallArgs,
  type ArchiveDelegationInput,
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
  type SessionModelChoice,
} from "./host.ts";
import {
  createPiRoamSessionHost,
  isReleasedHandleError,
  normalizeSessionModelChoice,
  piRoamEnvironmentsPeer,
  piRoamServerPeer,
  piRoamSessionsPeer,
  ServerRuntimeToken,
  type PiRoamServerRuntimeValue,
} from "./piroam-host.ts";

export { isReleasedHandleError } from "./piroam-host.ts";
import { rolloverReasonCode } from "./messages.ts";
import { workbenchPlugin } from "./plugin.ts";
import { WorkbenchStore } from "./store.ts";

/** How long a timer-sweep `onBotIdle` notification suppresses repeats for the same operation. */
export const IDLE_SWEEP_NOTIFY_TTL_MS = 30_000;

/** A host-reported context occupancy figure (PR-13): tokens plus the model window when known. */
export interface BotContextUsageReport {
  contextTokens: number;
  windowTokens?: number | null | undefined;
  usableTokens?: number | null | undefined;
}

/**
 * Queries the host for a Bot's current context usage; `undefined` means
 * unavailable. A bare number is the token count (the window then comes
 * from `contextWindowTokens`, the worker's last report, or the steward
 * default window); an object report may carry the window/usable budget.
 */
export type BotContextUsageSource = (
  bot: BotRecord,
) =>
  | Promise<number | BotContextUsageReport | undefined>
  | number
  | BotContextUsageReport
  | undefined;

/**
 * Current branch of the repo at `dir` from `.git/HEAD` (QA Round 1
 * P2-6): handles plain `.git` directories and worktree `.git` files
 * (`gitdir: <path>`). Detached HEAD and unreadable repos yield
 * `undefined` — callers treat that as "branch unknown", never guess.
 */
export function resolveGitHeadBranch(dir: string): string | undefined {
  try {
    let gitDir = join(dir, ".git");
    if (!statSync(gitDir).isDirectory()) {
      // Worktree/submodule `.git` FILE: `gitdir: <path>` pointer.
      const dotGit = readFileSync(gitDir, "utf8");
      const link = /^gitdir:\s*(.+)$/m.exec(dotGit);
      if (!link?.[1]) return undefined;
      const target = link[1].trim();
      gitDir = target.startsWith("/") ? target : resolvePath(dir, target);
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const match = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/** How long a worker wake holds `SessionStart` awaiting rollover completion (QA Round 3). */
export const DEFAULT_WAKE_TIMEOUT_MS = 12_000;
/** Completion-poll cadence inside a held wake (QA Round 3). */
export const DEFAULT_WAKE_POLL_MS = 150;

/** Production idle-sweep cadence (`setInterval` ms) for the steward fallback sweep. */
export const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60_000;

/** Idle time past which the sweep rolls a Bot over (`idle_boundary`, PR-13). */
export const DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS = 12 * 60 * 60 * 1000;

function normalizeUsageReport(
  value: number | BotContextUsageReport | undefined,
): BotContextUsageReport | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? { contextTokens: value } : undefined;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    Number.isFinite(value.contextTokens) &&
    value.contextTokens >= 0
  ) {
    return {
      contextTokens: value.contextTokens,
      ...(value.windowTokens != null && Number.isFinite(value.windowTokens) && value.windowTokens > 0
        ? { windowTokens: value.windowTokens }
        : {}),
      ...(value.usableTokens != null && Number.isFinite(value.usableTokens) && value.usableTokens > 0
        ? { usableTokens: value.usableTokens }
        : {}),
    };
  }
  return undefined;
}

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

/** PR #19: most recent ARCHIVED executions per Bot carried in one snapshot (kept alongside the unarchived window so an opened archived sub-agent stays viewable). */
export const SNAPSHOT_ARCHIVED_EXECUTIONS_PER_BOT = 50;

/**
 * PR #19: normalise an optional `delegate_to_agent` sub-agent name.
 * `undefined`/`null` -> `null`; a non-string throws BEFORE anything is
 * persisted. Unicode control characters and line/paragraph separators
 * become spaces, whitespace runs collapse to one space, and the result
 * is trimmed (empty -> `null`). Names longer than 80 Unicode code
 * points keep the first 79 and gain an ellipsis — never rejected and
 * never split mid-surrogate-pair.
 */
export function normalizeDelegationName(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new TypeError("delegate_to_agent name must be a string");
  }
  const collapsed = value
    .replace(/\p{Cc}|[\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length === 0) return null;
  const codePoints = [...collapsed];
  if (codePoints.length <= 80) return collapsed;
  return `${codePoints.slice(0, 79).join("").trimEnd()}…`;
}

/** History versions shown (and kept) in the cognition panel. */
export const MAX_HISTORY_SHOWN = MAX_COGNITION_HISTORY;

/**
 * PR-12 memory-loop defaults: chat segments after 10 idle minutes
 * (memory-core's `DEFAULT_CHAT_SEGMENT_IDLE_MS`), reflection once
 * the Bot has been idle 2 minutes with new material, the production
 * idle sweep every minute, and a 2-minute budget for a one-shot
 * reflection session to answer.
 */
export const DEFAULT_REFLECTION_IDLE_MS = 120_000;
export const DEFAULT_MEMORY_LOOP_INTERVAL_MS = 60_000;
export const DEFAULT_REFLECTION_ONE_SHOT_TIMEOUT_MS = 120_000;
const REFLECTION_ONE_SHOT_POLL_MS = 250;
/**
 * Idle backoff after a `no_model` reflection failure (PR #14 §1.5):
 * idle passes do not retry (and create no sessions) until this long
 * after the failure — but the gate re-resolves the model cheaply, so
 * reflection resumes automatically the moment a usable model exists.
 * Manual “Reflect now” always bypasses the backoff.
 */
export const REFLECTION_NO_MODEL_BACKOFF_MS = 15 * 60_000;

/**
 * Pre-flight failure (PR #14 §1.2): no usable model from any source
 * (Bot `reflectModel`, Bot `mainModel`, or the bound session's
 * currently selected model), so NO one-shot session was created. The
 * reflection engine records this as `failed` with this message (the
 * `no_model` reason verbatim) and never advances the cursor.
 */
export class ReflectionNoModelError extends Error {
  readonly reason = "no_model";
  constructor(
    message = "no_model: no usable reflection model (reflectModel, mainModel, and the bound session's selected model are all unavailable)",
  ) {
    super(message);
    this.name = "ReflectionNoModelError";
  }
}

/**
 * PR #20: every registered session host is gone (released) — a
 * DIFFERENT failure from "no model": no alive host remains to even
 * ask for a model or make a session. Idle reflection records this
 * reason verbatim as `failed` (cursor untouched, NO `no_model`
 * backoff armed) and retries on the next tick, so a later-registered
 * alive host succeeds then. `code: "released"` keeps
 * `isReleasedHandleError` true for this error wherever it surfaces.
 */
export const SESSION_HOST_UNAVAILABLE_REASON = "session host unavailable (released); will retry";

export class SessionHostUnavailableError extends Error {
  readonly reason = SESSION_HOST_UNAVAILABLE_REASON;
  readonly code = "released";
  constructor(cause?: unknown) {
    // The message IS the recorded reflection reason — keep it exact;
    // the underlying released error rides along as `cause` instead.
    super(SESSION_HOST_UNAVAILABLE_REASON);
    this.name = "SessionHostUnavailableError";
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

/**
 * A created one-shot session reached a terminal submission/generation
 * failure (PR #14 §1.3) — thrown as soon as the failure is observed,
 * never at the poll timeout. `reason` is the host's failure code
 * (`no_model`, `model_error`, …) when it named one.
 */
export class ReflectionOneShotFailureError extends Error {
  readonly reason: string;
  constructor(reason: string, sessionId?: string | undefined) {
    super(
      `Reflection one-shot failed (reason: ${reason})${sessionId !== undefined ? ` for session ${sessionId}` : ""}`,
    );
    this.name = "ReflectionOneShotFailureError";
    this.reason = reason;
  }
}

/** The run-kind word of a `SessionControl.answer` result (string or `RunState` object spelling). */
export function sessionControlRunKind(
  answer: SessionControlAnswerResult | undefined | null,
): string {
  const run = answer?.run;
  if (typeof run === "string") return run.toLowerCase();
  if (run !== null && typeof run === "object" && typeof run.kind === "string") {
    return run.kind.toLowerCase();
  }
  return "";
}

/** The failure/stop reason of an answer result (top-level or nested `RunState.reason`). */
export function sessionControlAnswerReason(
  answer: SessionControlAnswerResult | undefined | null,
): string {
  if (typeof answer?.reason === "string" && answer.reason.length > 0) return answer.reason;
  const run = answer?.run;
  if (run !== null && typeof run === "object" && typeof run.reason === "string") return run.reason;
  return "";
}

/**
 * The terminal failure reason of a one-shot session's answer poll, or
 * `null` while the run is working/has not failed (PR #14 §1.3): a
 * `failed`/`stopped` run kind, or an explicit reason on an idle
 * answer. Returned immediately — callers must never wait out their
 * timeout once this names a reason.
 */
export function sessionControlTerminalFailure(
  answer: SessionControlAnswerResult | undefined | null,
): string | null {
  if (!answer) return null;
  const runKind = sessionControlRunKind(answer);
  const reason = sessionControlAnswerReason(answer);
  if (runKind === "failed" || runKind === "error" || runKind === "errored") return reason || "failed";
  if (runKind === "stopped" || runKind === "aborted") return reason || "stopped";
  if (reason.length > 0 && String(answer.state ?? "").toLowerCase() === "idle") return reason;
  return null;
}
/** Hard cap on captured events accepted per `captureEvents` call. */
const CAPTURE_BATCH_LIMIT = 1000;

/**
 * One isolated reflection run (PR-12): the host executes `prompt` in
 * a brand-new blank session (never the Bot's primary transcript) on
 * the bot's EFFECTIVE reflection model (PR #14 §1.1: `reflectModel`,
 * else `mainModel`, else the bound session's currently selected
 * model) and returns the model's text. For injected runners `model`
 * is the `provider/model` string of that effective model; the
 * built-in host path passes the host's choice object directly.
 * A throw records reflection `failed` (a `no_model` throw records
 * the `no_model` reason, cursor untouched).
 */
export interface ReflectionOneShotInput {
  bot: BotRecord;
  model: string | null;
  prompt: string;
  requestId: string;
}

export type ReflectionOneShotRunner = (
  input: ReflectionOneShotInput,
) => Promise<string | null> | string | null;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A usable `provider/model` name (PR #18 QA): a bare string without a
 * `/` (or with an empty side) is never a host-usable model — every
 * delegation/one-shot candidate must pass this before it can win.
 */
function usableProviderModelName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  return slash > 0 && slash < trimmed.length - 1 ? trimmed : null;
}

/**
 * Detected conversation language for prompt rules (PR #18 §4): delta
 * user/bookmark texts first, current cognition as fallback, `"zh"`
 * when still undecidable (the detector's own default).
 */
function promptConversationLanguage(primary: readonly string[], fallback: string): "zh" | "en" {
  if (hasConversationLanguageSignal(primary)) return detectConversationLanguage(primary);
  return detectConversationLanguage([fallback]);
}

function oneShotExcerpt(text: string, max: number): string {
  const flat = stripSenderTags(text).replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * The isolated reflection prompt (PR-12): current cognition, the
 * three convention layers (read-only conflict reference), new
 * episodes, and the user's own words + bookmarks since the cursor.
 * The model must answer with one JSON object; see
 * `parseReflectionOneShotOutput`.
 */
export function buildReflectionPrompt(input: ReflectionModelInput): string {
  const episodeLines = input.episodes
    .slice(0, 50)
    .map(
      (episode) =>
        `- [ep ${episode.id}] ${oneShotExcerpt(episode.title, 120)} (events ${episode.start_event_id}-${episode.end_event_id}): ${oneShotExcerpt(episode.summary, 400)}`,
    );
  const userLines: string[] = [];
  let budget = 12_000;
  for (const event of input.events) {
    if (event.actor !== "user" && event.kind !== "bookmark") continue;
    const line = `- [#e${event.id}] (${event.kind}) ${oneShotExcerpt(event.content, 600)}`;
    if (budget <= 0) break;
    budget -= line.length;
    userLines.push(line);
  }
  const language = promptConversationLanguage(
    input.events
      .filter((event) => event.actor === "user" || event.kind === "bookmark")
      .map((event) => event.content),
    input.currentCognition,
  );
  const languageRule =
    language === "zh"
      ? "7. 语言一致：用中文撰写 cognition、每个 episode 的 title 和 summary，以及每个 pendingChecks[].suspicion。例外：suggestedText 与 conventionExcerpt 保持用户/约定原文，绝不翻译。"
      : "7. Language consistency: write cognition, every episode title and summary, and every pendingChecks[].suspicion in English. Exception: keep suggestedText and conventionExcerpt verbatim in the user's / convention's original wording — never translate them.";
  return [
    "You are the idle-reflection organizer for a Pi Roam Workbench Bot. You run in an isolated one-shot session; the host parses your reply as JSON and persists it. Do not ask questions.",
    "",
    "Rules:",
    "1. Reply with ONLY one JSON object: {\"cognition\": \"<full new cognition.md markdown>\", \"pendingChecks\": [...], \"episodes\": []}. No markdown fences, no commentary.",
    "2. cognition is a FULL rewrite (not a patch), at most about 1500 tokens. Every bullet ends with an anchor [#e<id>] naming a real event below. Cover only what helps future collaboration: current focus, preferences, delegation strategy, project understanding. If nothing substantively changes, return the current cognition unchanged.",
    "3. Never edit conventions. For hard-rule / workflow / prohibition bookmarks, add a proposal: {\"type\":\"proposal\",\"suggestedLayer\":\"global|workspace|bot\",\"suggestedText\":\"<the original hard-rule wording>\",\"suspicion\":\"<why it is a hard rule>\",\"evidenceEventIds\":[<bookmark/event ids>]}. Preference/background bookmarks go into cognition, not proposals.",
    "4. If an existing convention looks outdated or conflicts with newer evidence, add a conflict: {\"type\":\"conflict\",\"conventionEventId\":<id or null>,\"conventionExcerpt\":\"<existing convention wording>\",\"suspicion\":\"<why it may be outdated>\",\"evidenceEventIds\":[...]}.",
    "5. episodes is normally [] (chat is already segmented). Add one only for a distinct titled segment: {\"kind\":\"chat_segment\",\"title\":\"...\",\"summary\":\"...\",\"startEventId\":N,\"endEventId\":M}.",
    "6. Do NOT copy or repeat the read-only `## Conventions` reference block below into `cognition` (the `cognitionMarkdown` value): `cognitionMarkdown` holds only `# Cognition` facts/observations, never conventions. Omit the `## Conventions (read-only reference — never modify)` section entirely from your reply.",
    languageRule,
    "",
    "## Current cognition.md",
    input.currentCognition.length > 0 ? input.currentCognition : "(none)",
    "",
    "## Conventions (read-only reference — never modify)",
    input.conventions,
    "",
    "## New episodes since the last reflection",
    episodeLines.length > 0 ? episodeLines.join("\n") : "(none)",
    "",
    "## User words and bookmarks since the last reflection",
    userLines.length > 0 ? userLines.join("\n") : "(none)",
  ].join("\n");
}

/** Extract the first JSON object from a one-shot reply (tolerates surrounding prose). */
function extractJsonObject(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("Reflection one-shot returned no JSON object");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    throw new Error(
      `Reflection one-shot returned unparseable JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Reflection one-shot JSON is not an object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * PR #17 §4: strip an echoed read-only Conventions reference section
 * from reflection-model cognition markdown. Despite rule 6 in
 * `buildReflectionPrompt`, a model may still append the prompt's
 * `## Conventions (read-only reference — never modify)` block to its
 * `cognitionMarkdown`; that echoed section (its heading plus body, up
 * to the next heading of the same or a higher level, or end of input)
 * is removed here, before the markdown is ever written to
 * `cognition.md`. Genuine `# Cognition` content above (and after) the
 * echoed section is preserved, and unrelated user headings — including
 * a plain `## Conventions` heading without the read-only reference
 * marker — are left untouched. Pure: no I/O, input returned verbatim
 * when no echoed section is present.
 */
export function stripEchoedConventionsSection(md: string): string {
  const lines = md.split("\n");
  const kept: string[] = [];
  let stripped = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const echo = line
      .trim()
      .match(/^(#{1,6})\s+Conventions\s*(?:\(\s*read-only\b|—\s*read-only\b|--\s*read-only\b)/i);
    if (echo === null) {
      kept.push(line);
      i += 1;
      continue;
    }
    stripped = true;
    const level = echo[1]!.length;
    i += 1;
    while (i < lines.length) {
      const heading = lines[i]!.match(/^(#{1,6})\s/);
      if (heading !== null && heading[1]!.length <= level) break;
      i += 1;
    }
  }
  if (!stripped) return md;
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** Parse a one-shot reflection reply into the engine's model output (validating loosely). */
export function parseReflectionOneShotOutput(text: string): ReflectionModelOutput {
  const parsed = extractJsonObject(text);
  const rawCognition = parsed.cognition;
  if (typeof rawCognition !== "string" || rawCognition.trim().length === 0) {
    throw new Error("Reflection one-shot reply is missing a non-empty cognition");
  }
  // PR #17 §4: never persist an echoed read-only Conventions section.
  const cognition = stripEchoedConventionsSection(rawCognition);
  if (cognition.trim().length === 0) {
    throw new Error("Reflection one-shot reply is missing a non-empty cognition");
  }
  const rawChecks = Array.isArray(parsed.pendingChecks) ? parsed.pendingChecks : [];
  const pendingChecks = rawChecks
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
    .map((item) => ({
      type: item.type === "proposal" ? ("proposal" as const) : ("conflict" as const),
      suggestedLayer:
        item.suggestedLayer === "global" || item.suggestedLayer === "workspace" || item.suggestedLayer === "bot"
          ? item.suggestedLayer
          : null,
      suggestedText: typeof item.suggestedText === "string" ? item.suggestedText : null,
      conventionEventId:
        typeof item.conventionEventId === "number" ? item.conventionEventId : null,
      conventionExcerpt: typeof item.conventionExcerpt === "string" ? item.conventionExcerpt : "",
      suspicion: typeof item.suspicion === "string" ? item.suspicion : "",
      evidenceEventIds: Array.isArray(item.evidenceEventIds)
        ? item.evidenceEventIds.filter((id): id is number => typeof id === "number")
        : [],
    }));
  const rawEpisodes = Array.isArray(parsed.episodes) ? parsed.episodes : [];
  const episodes = rawEpisodes
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
    .map((item) => ({
      kind: typeof item.kind === "string" ? item.kind : undefined,
      title: typeof item.title === "string" ? item.title : "",
      summary: typeof item.summary === "string" ? item.summary : "",
      startEventId: typeof item.startEventId === "number" ? item.startEventId : null,
      endEventId: typeof item.endEventId === "number" ? item.endEventId : null,
    }));
  return { cognition, pendingChecks, episodes };
}

/** The one-shot prompt for a chat-segment summary (title + summary as JSON). */
export function buildChatSegmentPrompt(input: ChatSegmentModelInput): string {
  const lines = input.events
    .slice(0, 120)
    .map((event) => `- [#e${event.id}] ${event.actor}/${event.kind}: ${oneShotExcerpt(event.content, 400)}`);
  const language = promptConversationLanguage(
    input.events
      .filter((event) => event.actor === "user" || event.kind === "bookmark")
      .map((event) => event.content),
    input.events.map((event) => event.content).join("\n"),
  );
  const languageRule =
    language === "zh"
      ? "语言一致：用中文撰写 title 和 summary。"
      : "Language consistency: write the title and summary in English.";
  return [
    "Summarize one chat segment of a Pi Roam Workbench Bot conversation. Reply with ONLY one JSON object: {\"title\": \"<short high-signal title>\", \"summary\": \"<2-4 sentence factual summary: what the user asked, what was decided/done, open items>\"}. No markdown fences.",
    languageRule,
    "",
    ...lines,
  ].join("\n");
}

/** Parse a one-shot segment reply; throws on unparseable output (caller falls back deterministically). */
export function parseChatSegmentOneShotOutput(text: string): { title: string; summary: string } {
  const parsed = extractJsonObject(text);
  const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
  const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
  if (title.length === 0 || summary.length === 0) {
    throw new Error("Segment one-shot reply is missing title/summary");
  }
  return { title, summary };
}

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
  /** Model context window source for occupancy % (PR-13); absent falls back to worker reports/steward default. */
  contextWindowTokens?:
    | number
    | ((bot: BotRecord) => Promise<number | null | undefined> | number | null | undefined)
    | undefined;
  /**
   * PR-13: when > 0, the steward idle sweep timer starts with the
   * server over every bound Bot session (worker-reported usage makes
   * the sweep meaningful without a host idle source). Unset = manual /
   * `startIdleSweep` only; `0` disables. Production facet: 60s.
   */
  idleSweepIntervalMs?: number | undefined;
  /** PR-13: idle time past which a sweep rolls a Bot over (`idle_boundary`). Defaults to 12h; `0` disables. */
  idleRolloverThresholdMs?: number | undefined;
  /** Bots the host reports idle, for timer-driven sweeps without an explicit source. */
  listIdleBots?: (() => Promise<readonly string[]> | readonly string[]) | undefined;
  /** Wake hook: invoked after a timer sweep records pending steward work for a Bot. */
  onBotIdle?: ((botId: string, sessionId: string, result: IdleBotSweepResult) => void | Promise<void>) | undefined;
  /**
   * PR-12: direct reflection model caller (tests / embedded hosts).
   * Wins over `runReflectionOneShot`. Returning `null` signals
   * "no model available" → reflection records `skipped`.
   */
  reflectionModelCaller?: ReflectionModelCaller | undefined;
  /** PR-12: chat-segment summarizer; wins over the one-shot path. */
  segmentModelCaller?: ChatSegmentModelCaller | undefined;
  /**
   * PR-12: isolated one-shot reflection runner. When unset, the
   * server builds one from the resolved `SessionHost` (fresh blank
   * session + `SessionControl` send/poll); with no host at all,
   * reflection records `skipped` instead of crashing.
   */
  runReflectionOneShot?: ReflectionOneShotRunner | undefined;
  /** PR-12: one-shot answer wait budget (default 2 minutes). */
  reflectionOneShotTimeoutMs?: number | undefined;
  /** PR-12: idle minutes before unsegmented chat becomes a segment (default 10). */
  chatSegmentIdleMs?: number | undefined;
  /** PR-12: Bot idle time before idle reflection may run (default 2 minutes). */
  reflectionIdleMs?: number | undefined;
  /**
   * PR-12: when > 0, the memory-loop timer starts with the server
   * (segment + reflect idle Bots on this cadence). Unset = manual /
   * sweep-only (tests); `0` disables. The production facet sets a
   * one-minute default.
   */
  memoryLoopIntervalMs?: number | undefined;
  /** PR-12: clock (epoch ms) for idle computations; defaults to `Date.now`. */
  clock?: (() => number) | undefined;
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
  /** Clock override (epoch ms) for idle-boundary computation; defaults to the server clock. */
  nowMs?: number | undefined;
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

/** Keep only primitive meta values from a capture payload (bounded, JSON-safe). */
function sanitizeCaptureMeta(meta: unknown): Record<string, unknown> | undefined {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
    if (key.length > 64) continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      out[key] = typeof value === "string" ? value.slice(0, 512) : value;
    }
    if (Object.keys(out).length >= 16) break;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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

/**
 * Whether a one-shot reflection session's answer belongs to OUR
 * prompt: authored by this plugin, or stamped at/after dispatch
 * (the same two signals delegation matching uses, either suffices
 * because the session was created solely for this prompt).
 */
export function reflectionAnswerMatches(
  answer: SessionControlAnswerRecord,
  startedAtMs: number,
): boolean {
  if (!answer || typeof answer.text !== "string" || answer.text.trim().length === 0) return false;
  const author = answer.author;
  if (author != null) {
    return author.kind === "plugin" && author.plugin === workbenchPlugin.name;
  }
  return typeof answer.at === "number" && answer.at > 0 && answer.at >= startedAtMs;
}

/** Whether a `SessionControl.answer` result shows a run still in progress. */
function delegationAnswerIsWorking(answer: SessionControlAnswerResult): boolean {
  const state = String(answer?.state ?? "").toLowerCase();
  const run = sessionControlRunKind(answer);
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
 * Strip a leading provider-UUID segment from a stored model label —
 * the exact rule `formatModelDisplay` applies in the web UI
 * (`plugins/workbench/ui.ts`): `<uuid>/<provider>/<model>` displays as
 * `<provider>/<model>`; anything else passes through unchanged.
 */
function stripProviderUuidPrefix(raw: string | null): string | null {
  if (raw == null || raw.length === 0) return null;
  const match = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(.+)$/i.exec(raw);
  return match !== null ? (match[1] ?? raw) : raw;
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
  /**
   * PR #20 "known dead" marks: hosts that failed with a
   * released-handle error (or were pruned as not alive). A poisoned
   * host is NEVER handed out again — WeakSet so dead instances do
   * not leak. Liveness (`isAlive()` observing the released `Things`
   * reference state) is only an optimisation: this mark is the
   * correctness backstop when detection misses a release and the
   * first real call on the host rejects with `released`.
   */
  private readonly poisonedHosts = new WeakSet<SessionHost>();
  /** Whether any session host is known released (pruned or poisoned) this process. */
  private sawReleasedSessionHost = false;
  /** Released-host rotation diagnostic recorded during the current reconciliation sweep. */
  private reconcileReleasedDiagnostic: Error | null = null;
  private readonly stewardModelCallback: StewardModelCallback | undefined;
  private readonly contextUsage: BotContextUsageSource | undefined;
  private readonly contextWindowTokens: WorkbenchServerOptions["contextWindowTokens"];
  private readonly idleRolloverThresholdMs: number;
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
  // -- PR-12 memory loop ----------------------------------------------------
  private readonly reflectionModelCallerOption: ReflectionModelCaller | undefined;
  private readonly segmentModelCallerOption: ChatSegmentModelCaller | undefined;
  private readonly runReflectionOneShotOption: ReflectionOneShotRunner | undefined;
  private readonly reflectionOneShotTimeoutMs: number;
  private readonly chatSegmentIdleMs: number;
  private readonly reflectionIdleMs: number;
  private readonly clockFn: () => number;
  private memoryLoopTimer: ReturnType<typeof setInterval> | null = null;
  /** In-flight memory-loop pass per Bot; concurrent triggers coalesce. */
  private readonly memoryLoopInFlight = new Map<string, Promise<ReflectionStatusView>>();
  /**
   * Per-Bot `no_model` reflection backoff until (epoch ms, PR #14
   * §1.5): set when a reflection attempt fails for want of a model;
   * idle passes skip reflection (creating no sessions) while it is in
   * the future and no model has appeared, manual passes bypass it.
   */
  private readonly reflectionNoModelBackoffUntil = new Map<string, number>();
  /** Last memory-loop failure a timer/manual sweep swallowed into status. */
  lastMemoryLoopError: Error | null = null;

  constructor(options: WorkbenchServerOptions = {}) {
    this.store = new WorkbenchStore(options.dataDir !== undefined ? { dataDir: options.dataDir } : {});
    this.sessionHostOption = options.sessionHost;
    this.stewardModelCallback = options.stewardModelCallback;
    this.contextUsage = options.contextUsage;
    this.contextWindowTokens = options.contextWindowTokens;
    const idleRolloverMs = options.idleRolloverThresholdMs ?? DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS;
    if (!Number.isFinite(idleRolloverMs) || idleRolloverMs < 0) {
      throw new RangeError(`Invalid idle rollover threshold: ${options.idleRolloverThresholdMs}`);
    }
    this.idleRolloverThresholdMs = idleRolloverMs;
    const idleSweepMs = options.idleSweepIntervalMs;
    if (idleSweepMs !== undefined && (!Number.isFinite(idleSweepMs) || idleSweepMs < 0)) {
      throw new RangeError(`Invalid idle sweep interval: ${options.idleSweepIntervalMs}`);
    }
    this.listIdleBots = options.listIdleBots;
    this.onBotIdle = options.onBotIdle;
    const startupGraceMs = options.delegationStartupGraceMs ?? DEFAULT_DELEGATION_STARTUP_GRACE_MS;
    if (!Number.isFinite(startupGraceMs) || startupGraceMs < 0) {
      throw new RangeError(`Invalid delegation startup grace: ${options.delegationStartupGraceMs}`);
    }
    this.delegationStartupGraceMs = startupGraceMs;
    this.reflectionModelCallerOption = options.reflectionModelCaller;
    this.segmentModelCallerOption = options.segmentModelCaller;
    this.runReflectionOneShotOption = options.runReflectionOneShot;
    const oneShotTimeout = options.reflectionOneShotTimeoutMs ?? DEFAULT_REFLECTION_ONE_SHOT_TIMEOUT_MS;
    if (!Number.isFinite(oneShotTimeout) || oneShotTimeout <= 0) {
      throw new RangeError(`Invalid reflection one-shot timeout: ${options.reflectionOneShotTimeoutMs}`);
    }
    this.reflectionOneShotTimeoutMs = oneShotTimeout;
    const segmentIdle = options.chatSegmentIdleMs ?? DEFAULT_CHAT_SEGMENT_IDLE_MS;
    if (!Number.isFinite(segmentIdle) || segmentIdle < 0) {
      throw new RangeError(`Invalid chat segment idle threshold: ${options.chatSegmentIdleMs}`);
    }
    this.chatSegmentIdleMs = segmentIdle;
    const reflectionIdle = options.reflectionIdleMs ?? DEFAULT_REFLECTION_IDLE_MS;
    if (!Number.isFinite(reflectionIdle) || reflectionIdle < 0) {
      throw new RangeError(`Invalid reflection idle threshold: ${options.reflectionIdleMs}`);
    }
    this.reflectionIdleMs = reflectionIdle;
    this.clockFn = options.clock ?? (() => Date.now());
    const memoryLoopIntervalMs = options.memoryLoopIntervalMs;
    if (memoryLoopIntervalMs !== undefined && (!Number.isFinite(memoryLoopIntervalMs) || memoryLoopIntervalMs < 0)) {
      throw new RangeError(`Invalid memory loop interval: ${memoryLoopIntervalMs}`);
    }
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
    if (memoryLoopIntervalMs !== undefined && memoryLoopIntervalMs !== 0) {
      this.startMemoryLoopTimer(memoryLoopIntervalMs);
    }
    // PR-13 steward idle sweep: same timer family as the memory loop,
    // over every bound Bot (the sweep itself skips Bots with neither a
    // usage figure nor pending intent, and never resets mid-turn —
    // decisions land as pending intent for the worker's next boundary).
    if (idleSweepMs !== undefined && idleSweepMs !== 0) {
      this.startIdleSweep(idleSweepMs, async () => ({
        idleBotIds: this.store
          .listBots()
          .filter((bot) => bot.sessionId !== null)
          .map((bot) => bot.botId),
      }));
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
      if (this.poisonedHosts.has(host) || !sessionHostIsAlive(host)) {
        this.activeSessionHosts.delete(host);
        this.sawReleasedSessionHost = true;
      }
    }
  }

  /**
   * PR #20: mark `host` known-dead after it failed with a
   * released-handle error. The host is pruned from the registered
   * set and, via the poison mark, is never handed out again by any
   * resolution path (per-call pin included) on this server.
   */
  private poisonSessionHost(host: SessionHost): void {
    this.poisonedHosts.add(host);
    this.activeSessionHosts.delete(host);
    this.sawReleasedSessionHost = true;
  }

  /** Whether a host is usable right now: not poisoned and its liveness probe (if any) agrees. */
  private hostIsUsable(host: SessionHost): boolean {
    return !this.poisonedHosts.has(host) && sessionHostIsAlive(host);
  }

  /** Whether any session host is known to have been released (pruned dead or poisoned). */
  private hasKnownDeadSessionHost(): boolean {
    return this.sawReleasedSessionHost;
  }

  /**
   * Every currently usable host for BACKGROUND work, newest first
   * and de-duplicated: registered per-instance hosts, then the
   * configured supplier/fixed host when it is a different host.
   * Dead/poisoned registered hosts are pruned as a side effect (and
   * remembered, so "all hosts dead" stays distinguishable from
   * "no host was ever configured"). The per-call host is NOT
   * included here — background enumeration is only for callers
   * outside any RPC context; `withAliveSessionHost` handles the
   * pinned case separately.
   */
  private aliveSessionHostCandidates(): SessionHost[] {
    const candidates: SessionHost[] = [];
    const seen = new Set<SessionHost>();
    const offer = (host: SessionHost | undefined): void => {
      if (host === undefined || seen.has(host)) return;
      seen.add(host);
      candidates.push(host);
    };
    const registered = [...this.activeSessionHosts].reverse();
    for (const host of registered) {
      if (this.poisonedHosts.has(host) || !sessionHostIsAlive(host)) {
        this.activeSessionHosts.delete(host);
        this.sawReleasedSessionHost = true;
        continue;
      }
      offer(host);
    }
    const option = this.sessionHostOption;
    if (typeof option === "function") {
      let supplied: SessionHost | undefined;
      try {
        supplied = (option as () => SessionHost | undefined)();
      } catch (error) {
        // A throwing supplier (released instance) yields no candidate;
        // a released throw is remembered as a known-dead host.
        if (isReleasedHandleError(error)) this.sawReleasedSessionHost = true;
        supplied = undefined;
      }
      if (supplied !== undefined) {
        if (this.hostIsUsable(supplied)) offer(supplied);
        else this.sawReleasedSessionHost = true;
      }
    } else if (option !== undefined) {
      if (this.hostIsUsable(option)) offer(option);
      else this.sawReleasedSessionHost = true;
    }
    return candidates;
  }

  /**
   * Run `operation` against an alive session host, rotating past
   * released hosts (PR #20). This is the ONLY host-selection path
   * background work (timers, sweeps, startup recovery — anything
   * outside an RPC context) should use:
   * - Inside `runWithSessionHost(...)` (a manual RPC) the calling
   *   instance's host is used UNCHANGED, exactly once; a released
   *   failure there still poisons the host for future calls but is
   *   never retried on another host.
   * - Outside any RPC, hosts are tried newest-first, once per
   *   distinct host: a released-handle failure poisons that host
   *   and the operation retries on the next alive host. A
   *   non-released error is NEVER retried.
   * - When no host succeeds: `SessionHostUnavailableError` if
   *   hosts are known released/dead, otherwise a plain
   *   "No session host configured" error (headless servers that
   *   never had a host keep their historical behaviour).
   * `options.onReleased` fires per released failure (diagnostics).
   */
  private async withAliveSessionHost<T>(
    operation: (host: SessionHost) => Promise<T>,
    options?: { onReleased?: (error: unknown, host: SessionHost) => void },
  ): Promise<T> {
    const perCall = sessionHostContext.getStore();
    if (perCall) {
      try {
        return await operation(perCall);
      } catch (error) {
        if (isReleasedHandleError(error)) {
          this.poisonSessionHost(perCall);
          options?.onReleased?.(error, perCall);
        }
        throw error;
      }
    }
    const tried = new Set<SessionHost>();
    let lastReleased: unknown;
    let sawReleased = false;
    for (;;) {
      const candidates = this.aliveSessionHostCandidates().filter((host) => !tried.has(host));
      if (candidates.length === 0) break;
      const host = candidates[0] as SessionHost;
      tried.add(host);
      try {
        return await this.runWithSessionHost(host, () => operation(host));
      } catch (error) {
        if (!isReleasedHandleError(error)) throw error;
        sawReleased = true;
        lastReleased = error;
        this.poisonSessionHost(host);
        options?.onReleased?.(error, host);
        // Defensive bound: distinct hosts are finite in every real
        // registry, but a fabricating supplier must not spin forever.
        if (tried.size >= 100) break;
        continue;
      }
    }
    if (sawReleased || this.hasKnownDeadSessionHost()) {
      throw new SessionHostUnavailableError(lastReleased);
    }
    throw new Error("No session host configured");
  }

  /**
   * The host for the current call, by precedence: the per-call host of
   * the dispatching Served instance (async context), then the newest
   * alive registered per-instance host (background timers), then the
   * configured supplier/fixed host. A released instance's host is
   * never returned when any alive alternative exists.
   *
   * PR #20: the per-call host is PINNED — a manual RPC uses its
   * calling instance's host unchanged even when that host's liveness
   * probe already reads dead (its own calls then surface the
   * released error, and the failure poisons it). Poisoned hosts are
   * the one exception: a known-dead host is never handed out again.
   * Background callers that need rotation use
   * `withAliveSessionHost`, not this resolver.
   */
  resolveSessionHost(): SessionHost | undefined {
    const perCall = sessionHostContext.getStore();
    if (perCall && !this.poisonedHosts.has(perCall)) return perCall;
    return this.aliveSessionHostCandidates()[0];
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
    this.stopMemoryLoopTimer();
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
      // PR #20: startup recovery is background work (a constructor
      // microtask, outside any RPC) — rotate past a released newest
      // host to the next alive one instead of failing this Bot.
      try {
        this.memoryFor(bot.botId);
        const sessionId = bot.sessionId;
        let outcome: "disabled" | "missing";
        try {
          outcome = await this.withAliveSessionHost(async (sessionHost) => {
            const agent = sessionHost.sessionAgent?.(sessionId);
            const conversation = sessionHost.primaryConversationKey?.(sessionId);
            if (!agent || conversation === undefined) return "missing" as const;
            await agent.setCompaction({ conversation, compaction: { enabled: false } });
            return "disabled" as const;
          });
        } catch (error) {
          if (
            !(error instanceof SessionHostUnavailableError) &&
            errorMessage(error) === "No session host configured"
          ) {
            // Headless server that never had a host: historical
            // `missing` outcome, not a failure.
            outcome = "missing";
          } else {
            throw error;
          }
        }
        if (outcome === "disabled") result.disabled.push(sessionId);
        else result.missing.push(bot.botId);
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
   * Record a manual rollover request (workbench button/command) as a
   * claimed pending steward operation (QA Round 1 P1-1): the claim
   * persists `pending_rollover = <reason>` AND the pending operation
   * the worker adopts. The Bot's worker executes `conversation.reset`
   * at its next genuine turn boundary — immediately via its idle
   * poll when the Bot is idle, or at `onRunEnd` when a turn is in
   * progress — never mid-turn and never from the server (the server
   * facet has no reset API; the worker owns the durable conversation).
   */
  requestBotRollover(botId: string, reason = "manual"): BotSessionRecord {
    const { memory } = this.memoryFor(botId);
    memory.claimStewardOperation({ action: "switch", reason, initialState: "pending" });
    const claimed = memory.getBotSession();
    if (claimed && claimed.pending_rollover == null) {
      // Another steward operation is in flight (e.g. a compaction):
      // keep the rollover intent queued behind it explicitly.
      return memory.setPendingRollover(reason);
    }
    return this.requireBotSession(memory, botId);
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
      const sessionBefore = memory.getBotSession();
      let report: BotContextUsageReport | undefined;
      if (supplied?.contextTokens == null && this.contextUsage) {
        try {
          report = normalizeUsageReport(await this.contextUsage(bot));
        } catch {
          report = undefined;
        }
      }
      // Preference: explicit metrics → host usage source → the
      // worker's last reported occupancy (PR-13) → steward base.
      const contextTokens =
        supplied?.contextTokens ??
        report?.contextTokens ??
        sessionBefore?.last_context_tokens ??
        (sessionBefore != null && sessionBefore.base_tokens > 0 ? sessionBefore.base_tokens : undefined);
      const windowTokens =
        supplied?.windowTokens ??
        report?.windowTokens ??
        (await this.hostModelContextWindow(bot)) ??
        sessionBefore?.last_context_window_tokens ??
        (await this.resolveContextWindowTokens(bot));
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
      // Idle-boundary rollover (PR-13): a Bot idle past the threshold
      // rolls over deterministically even below the token soft line.
      let rolloverTrigger = supplied?.rolloverTrigger;
      if (rolloverTrigger === undefined && this.idleRolloverThresholdMs > 0) {
        const lastActivity = memory.lastEventTimestampMs();
        const nowMs = input.nowMs ?? this.clockFn();
        if (lastActivity !== null && nowMs - lastActivity >= this.idleRolloverThresholdMs) {
          rolloverTrigger = "idle_boundary";
        }
      }
      const enrichment = this.handoffEnrichment(memory);
      const decision = await this.stewardFor(botId).decide({
        ...enrichment,
        ...supplied,
        // Verbatim conventions always come fresh from disk (PR-13):
        // a caller-supplied copy can never substitute for the files.
        verbatimConventions: enrichment.verbatimConventions,
        ...(rolloverTrigger !== undefined ? { rolloverTrigger } : {}),
        ...(windowTokens !== undefined ? { windowTokens } : {}),
        ...(report?.usableTokens != null ? { usableTokens: report.usableTokens } : {}),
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
        // QA Round 2/3: wake a dormant worker (held until the
        // pending work clears) so its poll can execute it — idle
        // workers stop after ~5 minutes. Fire-and-forget: the sweep
        // tick must not block on the held wake.
        if (pendingRollover || pendingCompaction) {
          void this.wakeBotWorker(bot);
        }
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
   * The currently selected model's REAL `contextWindow` from the host
   * (PR #14 §4.2): the bound session's `sessionModelInfo` window when
   * the host catalog names one. `undefined` when the host cannot tell
   * or the model declares no window — callers then fall back down
   * their chain, ending at the steward default ONLY in that case.
   */
  /**
   * The bound session's `sessionModelInfo` read once, safely (PR #15):
   * `undefined` when the host cannot tell, has no bound session, or the
   * read throws a non-released error — callers fall back down their own
   * chains and never fabricate a model/window from an unreadable host.
   *
   * PR #20: the read goes through `withAliveSessionHost`, so a
   * released newest host is poisoned and the read rotates to the
   * next alive host. If every host is released it throws
   * `SessionHostUnavailableError` (and a pinned per-call host's
   * released error rethrows as-is) — callers for which "no host" is
   * a legitimate fallback (window reads, headers) catch that and
   * degrade to `undefined`; callers where conflating it with "no
   * model" would be wrong (one-shot/delegation model resolution)
   * let it propagate.
   */
  private async sessionModelInfoFor(
    bot: BotRecord,
    options?: { onReleased?: (error: unknown, host: SessionHost) => void },
  ): Promise<
    { choice: SessionModelChoice | null; contextWindow?: number | null | undefined } | undefined
  > {
    if (bot.sessionId === null) return undefined;
    const sessionId = bot.sessionId;
    try {
      return await this.withAliveSessionHost(
        async (host) => {
          if (!host.sessionModelInfo) return undefined;
          return await host.sessionModelInfo(sessionId);
        },
        options,
      );
    } catch (error) {
      if (error instanceof SessionHostUnavailableError || isReleasedHandleError(error)) {
        throw error;
      }
      // No host at all, or a non-released read failure: "cannot tell".
      return undefined;
    }
  }

  private async hostModelContextWindow(bot: BotRecord): Promise<number | undefined> {
    let info: Awaited<ReturnType<WorkbenchServer["sessionModelInfoFor"]>>;
    try {
      info = await this.sessionModelInfoFor(bot, {
        onReleased: (error) => {
          this.lastIdleSweepError = new Error(
            `session host released (${errorMessage(error)}); poisoned and rotating to next alive host`,
          );
        },
      });
    } catch {
      // All hosts released: the window falls back down the caller's
      // chain exactly as an unreadable host-selection read did.
      return undefined;
    }
    const window = info?.contextWindow;
    return window != null && Number.isFinite(window) && window > 0 ? Math.floor(window) : undefined;
  }

  /** Model window from the configured source, when it can name one (PR-13). */
  private async resolveContextWindowTokens(bot: BotRecord): Promise<number | undefined> {
    const source = this.contextWindowTokens;
    if (source == null) return undefined;
    try {
      const value = typeof source === "function" ? await source(bot) : source;
      return value != null && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Deterministic handoff/checkpoint material assembled server-side
   * (PR-13): the three convention layers verbatim from disk, active
   * and recent delegations, and pointers into recent events. Caller
   * supplied steward fields win over everything here except
   * `verbatimConventions`, which always reflects the files as they
   * are right now. This is also the no-model fallback: it never
   * blocks a rollover and never paraphrases user conventions.
   */
  private handoffEnrichment(memory: Memory): Partial<StewardInput> {
    const layers = memory.readLayeredConventions();
    const verbatimConventions: VerbatimConventions = {
      global: layers.global,
      workspace: layers.workspace,
      bot: layers.bot,
    };
    const delegations = memory.listDelegations({ limit: 5 });
    const active = delegations.filter(
      (row) => row.status === "creating" || row.status === "running",
    );
    const recent = delegations
      .filter((row) => row.status !== "creating" && row.status !== "running")
      .slice(0, 2);
    const runningAgents = [...active, ...recent].map((row) => ({
      execId: row.exec_id,
      role: row.role,
      status: row.status,
      briefEvent: row.brief_event,
    }));
    const events = memory.listRecentEvents(12);
    // §4.1: handoff narratives never surface raw `<sender …/>` tags
    // (the stored event content itself is untouched).
    const truncate = (text: string, max = 160): string => {
      const clean = stripSenderTags(text);
      return clean.length > max ? `${clean.slice(0, max)}…` : clean;
    };
    const flatten = (text: string): string => truncate(text.replace(/\s+/g, " ").trim());
    // PR #18 §1: deterministic goal/decisions — cognition focus bullets,
    // then dedicated newest-user-message / since-rollover-bookmark
    // queries (never the mixed 12-event window), then cognition
    // decision bullets / newest chat-segment summary. Caller-supplied
    // fields still win via the caller's merge order.
    const cognition = memory.readCognition();
    const goalBullets = extractCognitionBullets(
      cognition,
      ["Current focus", "当前重点", "当前目标"],
      3,
    )
      .map((bullet) => flatten(bullet))
      .filter((bullet) => bullet.length > 0);
    let currentGoal = goalBullets.length > 0 ? goalBullets.join("；") : "";
    if (currentGoal.length === 0) {
      const latestUser = memory.listRecentUserMessages(1)[0];
      if (latestUser) currentGoal = flatten(latestUser.content);
    }
    if (currentGoal.length === 0) {
      const episodes = memory.listEpisodes({ botId: memory.botId, limit: 50 });
      const segment = episodes.find(
        (episode) =>
          episode.kind === "chat_segment" && stripSenderTags(episode.summary).trim().length > 0,
      );
      if (segment) currentGoal = flatten(segment.summary);
    }
    const bookmarks = memory
      .listBookmarksSinceLastRollover(5)
      .map((event) => ({ text: flatten(event.content), eventId: event.id }))
      .filter((decision) => decision.text.length > 0);
    // Bookmarks render with their `[#e<id>]` anchor; cognition bullets
    // carry their own inline anchors in text and stay text-only.
    const decisionInput: StewardInput["keyDecisions"] =
      bookmarks.length > 0
        ? bookmarks
        : extractCognitionBullets(cognition, ["Decisions", "关键决定", "决定"], 5)
            .map((bullet) => flatten(bullet))
            .filter((text) => text.length > 0)
            .map((text) => ({ text }));
    return {
      verbatimConventions,
      ...(runningAgents.length > 0 ? { runningAgents } : {}),
      ...(active.length > 0
        ? {
            openItems: active.map(
              (row) => `等待执行 Agent ${row.exec_id}（${row.role}）回报 [#e${row.brief_event}]`,
            ),
            nextStep: `等执行 Agent ${active[0]?.exec_id} 回报后继续`,
          }
        : {}),
      ...(currentGoal.length > 0 ? { currentGoal } : {}),
      ...(decisionInput !== undefined && decisionInput.length > 0
        ? { keyDecisions: decisionInput }
        : {}),
      ...(events.length > 0 ? { evidenceAnchors: events.slice(-5).map((event) => event.id) } : {}),
    };
  }

  // -- PR-12 memory loop: segmentation + idle reflection -------------------
  // Scheduling law: segment unsegmented chat (idle-gated, or forced
  // by a manual trigger), then reflect ONLY when the Bot has been
  // idle past `reflectionIdleMs` (manual triggers bypass idleness)
  // AND new episodes/bookmarks exist past the reflection cursor.
  // Nothing new → no model call, no spinning. Reflection itself is
  // cursor-atomic in memory-core: failures record `failed` (or
  // `skipped` with no model) and never advance the watermark, and
  // the whole pass runs in an isolated one-shot session that never
  // touches the Bot's primary transcript.

  /**
   * The reflection-status view for one Bot (state + cursor + pending +
   * EFFECTIVE model, PR #14 §1.6): the model that will actually run
   * the next reflection — `reflectModel`, else `mainModel`, else the
   * bound session's currently selected model — never a bare `(none)`
   * while the main session has a usable model selected.
   */
  async reflectionStatusViewFor(bot: BotRecord, memory: Memory): Promise<ReflectionStatusView> {
    const state = memory.getReflectionState();
    const pending = memory.reflectionPendingCounts();
    const resolved = await this.resolveOneShotModel(bot).catch(() => null);
    return {
      botId: bot.botId,
      status: state.status,
      reason: state.reason,
      lastRunAt: state.last_run_at,
      lastEventId: state.last_event_id,
      lastEpisodeId: state.last_episode_id,
      pendingEvents: pending.events,
      pendingBookmarks: pending.bookmarks,
      pendingEpisodes: pending.episodes,
      reflectModel: resolved?.label ?? null,
    };
  }

  /** `reflectionStatus` (UI bridge): the status view without running anything. */
  async reflectionStatus(botId: string): Promise<ReflectionStatusView> {
    const { bot, memory } = this.memoryFor(botId);
    return await this.reflectionStatusViewFor(bot, memory);
  }

  /** `requestReflection` (UI bridge): manual “立即整理” — segment now, then reflect now. */
  async requestReflection(botId: string): Promise<ReflectionStatusView> {
    return this.runMemoryLoopForBot(botId, { trigger: "manual" });
  }

  /**
   * One memory-loop pass for a Bot (manual or idle), coalescing
   * concurrent triggers per Bot onto a single in-flight pass. Model
   * failures surface in the returned status view (`failed`/`skipped`
   * with a reason) instead of throwing at the caller.
   */
  runMemoryLoopForBot(
    botId: string,
    options: { trigger: "manual" | "idle"; nowMs?: number | undefined } = { trigger: "idle" },
  ): Promise<ReflectionStatusView> {
    const existing = this.memoryLoopInFlight.get(botId);
    if (existing) return existing;
    const promise: Promise<ReflectionStatusView> = (async (): Promise<ReflectionStatusView> => {
      try {
        return await this.runMemoryLoopOnce(botId, options);
      } finally {
        this.memoryLoopInFlight.delete(botId);
      }
    })();
    this.memoryLoopInFlight.set(botId, promise);
    return promise;
  }

  private async runMemoryLoopOnce(
    botId: string,
    options: { trigger: "manual" | "idle"; nowMs?: number | undefined },
  ): Promise<ReflectionStatusView> {
    const { bot, memory } = this.memoryFor(botId);
    const nowMs = options.nowMs ?? this.clockFn();
    const manual = options.trigger === "manual";
    // PR #18 §3: a manual pass is visibly `running` from its very
    // start (before segmentation), so a second 立即整理 click / status
    // poll never shows the stale previous terminal status.
    if (manual) {
      try {
        memory.recordReflectionStatus({
          status: "running",
          reason: "Reflection in progress",
        });
      } catch {
        // Status recording is best-effort against a broken store.
      }
    }
    try {
      await memory.segmentChat({
        force: manual,
        idleThresholdMs: this.chatSegmentIdleMs,
        nowMs,
        modelCaller: this.segmentCallerFor(bot),
      });
    } catch (error) {
      const message = errorMessage(error);
      this.lastMemoryLoopError = error instanceof Error ? error : new Error(message);
      try {
        memory.recordReflectionStatus({
          status: "failed",
          reason: `Chat segmentation failed: ${message}`,
        });
      } catch {
        // Status recording is best-effort against a broken store.
      }
      return await this.reflectionStatusViewFor(bot, memory);
    }

    const pending = memory.reflectionPendingCounts();
    // Automatic (idle) reflection triggers ONLY on a new episode or a
    // new bookmark past the cursor (QA Round 1 P1): arbitrary raw
    // chat events and UI-written audit events (cognition saves,
    // pending-check resolutions) must never wake the reflection
    // model — segmentation turns chat into episodes first, and one
    // pass then reflects once per segment instead of once per raw
    // event. Manual triggers keep the broader any-new-material gate
    // (the engine itself no-ops when its delta is empty).
    const hasReflectTrigger = manual
      ? pending.events > 0 || pending.episodes > 0
      : pending.episodes > 0 || pending.bookmarks > 0;
    if (!hasReflectTrigger) {
      // PR #18 §3: a manual click with nothing new must still end in a
      // terminal status — never leave the `running` recorded above
      // stuck. Idle passes keep their previous recorded status.
      if (manual) {
        try {
          memory.recordReflectionStatus({ status: "idle", reason: "No new events" });
        } catch {
          // Best-effort status write; the view below still reports truth.
        }
      }
      return await this.reflectionStatusViewFor(bot, memory);
    }
    if (!manual) {
      const lastActivity = memory.lastEventTimestampMs();
      if (lastActivity !== null && nowMs - lastActivity < this.reflectionIdleMs) {
        return await this.reflectionStatusViewFor(bot, memory);
      }
      // PR #14 §1.5 idle `no_model` backoff: while backed off, an idle
      // pass re-resolves the model cheaply (a host read, never a
      // session) and skips reflection entirely while no model exists —
      // the recorded `failed`/`no_model` status stands. The moment a
      // model resolves, the backoff clears and this same idle pass
      // proceeds. Manual passes never reach this gate.
      const backoffUntil = this.reflectionNoModelBackoffUntil.get(botId);
      if (backoffUntil !== undefined && nowMs < backoffUntil) {
        let resolved: Awaited<ReturnType<WorkbenchServer["resolveOneShotModel"]>>;
        try {
          resolved = await this.resolveOneShotModel(bot);
        } catch (error) {
          if (error instanceof SessionHostUnavailableError) {
            // PR #20: all hosts released behind the backoff — record
            // the unavailable failure (cursor untouched) instead of
            // leaving the stale no_model status standing. The old
            // backoff is neither armed anew nor cleared by this.
            this.lastMemoryLoopError = error;
            try {
              memory.recordReflectionStatus({
                status: "failed",
                reason: SESSION_HOST_UNAVAILABLE_REASON,
              });
            } catch {
              // Best-effort status write; the view below reports truth.
            }
            return await this.reflectionStatusViewFor(bot, memory);
          }
          resolved = null;
        }
        if (!resolved) {
          return await this.reflectionStatusViewFor(bot, memory);
        }
        this.reflectionNoModelBackoffUntil.delete(botId);
      }
    }
    try {
      await memory.reflect(this.reflectionCallerFor(bot, nowMs));
    } catch (error) {
      // The engine already recorded `failed` + reason; keep it for the timer path.
      this.lastMemoryLoopError = error instanceof Error ? error : new Error(errorMessage(error));
    }
    // PR #18 §3 backstop: a manual pass whose engine no-ops without
    // recording a status must not strand the opening `running`.
    if (manual) {
      try {
        if (memory.getReflectionState().status === "running") {
          memory.recordReflectionStatus({ status: "idle", reason: "No new events" });
        }
      } catch {
        // Best-effort status write.
      }
    }
    return await this.reflectionStatusViewFor(bot, memory);
  }

  /**
   * One idle memory-loop sweep over every bound Bot session (the
   * timer tick and the test/manual entry point): each Bot segments
   * and reflects only past its idle thresholds with new material.
   * Per-Bot failures are isolated and recorded, never thrown.
   */
  async sweepIdleMemory(nowMs?: number): Promise<ReflectionStatusView[]> {
    const views: ReflectionStatusView[] = [];
    for (const bot of this.store.listBots()) {
      if (bot.sessionId === null) continue;
      try {
        views.push(await this.runMemoryLoopForBot(bot.botId, { trigger: "idle", nowMs }));
      } catch (error) {
        this.lastMemoryLoopError = error instanceof Error ? error : new Error(errorMessage(error));
        try {
          views.push(await this.reflectionStatus(bot.botId));
        } catch {
          // Unknown Bot between listing and reading: skip it in this sweep.
        }
      }
    }
    return views;
  }

  /** Start the periodic idle memory-loop timer (see `memoryLoopIntervalMs`). */
  startMemoryLoopTimer(intervalMs: number): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(`Invalid memory loop interval: ${intervalMs}`);
    }
    this.stopMemoryLoopTimer();
    this.memoryLoopTimer = setInterval(() => {
      void this.sweepIdleMemory().catch((error: unknown) => {
        this.lastMemoryLoopError = error instanceof Error ? error : new Error(errorMessage(error));
      });
    }, intervalMs);
    this.memoryLoopTimer.unref?.();
  }

  stopMemoryLoopTimer(): void {
    if (this.memoryLoopTimer !== null) {
      clearInterval(this.memoryLoopTimer);
      this.memoryLoopTimer = null;
    }
  }

  /**
   * Effective one-shot model for a Bot (PR #14 §1.1), in order:
   * 1. the Bot's `reflectModel` (configured and host-usable, i.e.
   *    `provider/model`-shaped);
   * 2. else the Bot's `mainModel` (same usability rule);
   * 3. else the bound main session's ACTUALLY selected model — read
   *    from the host (`ConversationChoice`), the chat-input picker
   *    choice, whether or not any registry column recorded it — as
   *    the raw choice object the host accepts verbatim.
   * `null` when no source yields a usable model: callers pre-flight
   * on this and create NO session.
   */
  private async resolveOneShotModel(
    bot: BotRecord,
  ): Promise<{ hostModel: string | SessionModelChoice; runnerModel: string; label: string } | null> {
    const fromName =
      usableProviderModelName(bot.reflectModel) ?? usableProviderModelName(bot.mainModel);
    if (fromName !== null) {
      return { hostModel: fromName, runnerModel: fromName, label: fromName };
    }
    let info: Awaited<ReturnType<WorkbenchServer["sessionModelInfoFor"]>>;
    try {
      info = await this.sessionModelInfoFor(bot, {
        onReleased: (error) => {
          this.lastMemoryLoopError = new Error(
            `session host released (${errorMessage(error)}); poisoned and rotating to next alive host`,
          );
        },
      });
    } catch (error) {
      // PR #20: "no alive host" is NOT "no model" — every host is
      // released, so there is nobody to ask for the session's
      // selected model. Surface the unavailable failure (callers
      // record `failed` with the unavailable reason and arm NO
      // `no_model` backoff) instead of swallowing it into `null`.
      if (error instanceof SessionHostUnavailableError || isReleasedHandleError(error)) {
        throw new SessionHostUnavailableError(error);
      }
      info = undefined;
    }
    const choice = normalizeSessionModelChoice(info?.choice);
    if (choice !== null) {
      const runnerModel = `${choice.provider}/${choice.model}`;
      return { hostModel: choice, runnerModel, label: runnerModel };
    }
    // No usable choice from an ALIVE host (or no host was ever
    // configured): the historical pre-flight `null` ("no model").
    // But when no alive host remains and released hosts are known,
    // the honest answer is unavailable, not no_model — including
    // the pinned per-call case where the calling host itself was
    // just poisoned by its released read above.
    if (!sessionHostContext.getStore()) {
      if (this.aliveSessionHostCandidates().length === 0 && this.hasKnownDeadSessionHost()) {
        throw new SessionHostUnavailableError();
      }
    }
    return null;
  }

  /** Arm the idle `no_model` backoff for one Bot (PR #14 §1.5). */
  private noteReflectionNoModel(botId: string, nowMs: number): void {
    this.reflectionNoModelBackoffUntil.set(botId, nowMs + REFLECTION_NO_MODEL_BACKOFF_MS);
  }

  /** Whether an error is a `no_model` failure (arming idle backoff). */
  private static isNoModelError(error: unknown): boolean {
    if (error instanceof ReflectionNoModelError) return true;
    const reason = (error as { reason?: unknown } | null)?.reason;
    if (typeof reason === "string" && reason.trim().toLowerCase() === "no_model") return true;
    return errorMessage(error).includes("no_model");
  }

  /** The segment summarizer for one Bot: explicit caller, else the one-shot path. */
  private segmentCallerFor(bot: BotRecord): ChatSegmentModelCaller {
    const direct = this.segmentModelCallerOption;
    if (direct) {
      return (input) => direct(input);
    }
    return async (input) => {
      const runner = this.runReflectionOneShotOption;
      if (!runner && !this.resolveSessionHost()?.makeWorkspace) return null;
      // Pre-flight (PR #14 §1.2): no usable model — create NO session;
      // the deterministic fallback summary still segments the chat.
      // (Segment fallbacks never arm the REFLECTION backoff — that is
      // owned by the reflection caller/gate, §1.5.)
      const resolved = await this.resolveOneShotModel(bot).catch(() => null);
      if (resolved === null) {
        return null;
      }
      const requestId = `segment:${bot.botId}:${randomUUID()}`;
      const prompt = buildChatSegmentPrompt(input);
      const text = runner
        ? await runner({ bot, model: resolved.runnerModel, prompt, requestId })
        : await this.runHostOneShot(bot, { model: resolved.hostModel, prompt, requestId });
      if (text === null || text.trim().length === 0) return null;
      return parseChatSegmentOneShotOutput(text);
    };
  }

  /** The reflection model caller for one Bot: explicit caller, else the one-shot path. */
  private reflectionCallerFor(
    bot: BotRecord,
    nowMs?: number | undefined,
  ): ReflectionModelCaller {
    const direct = this.reflectionModelCallerOption;
    if (direct) {
      // PR #17 §4: an injected caller can echo the read-only
      // Conventions section just like the one-shot model can; strip
      // it here too so it is never written to cognition.md.
      return async (input) => {
        const output = await direct(input);
        if (typeof output === "string") return stripEchoedConventionsSection(output);
        if (output === null || output === undefined) return output;
        const cognition = stripEchoedConventionsSection(output.cognition);
        return cognition === output.cognition ? output : { ...output, cognition };
      };
    }
    return async (input) => {
      const at = nowMs ?? this.clockFn();
      // Every pass (manual included) resolves fresh here; the
      // `no_model` backoff only ever gates IDLE passes, enforced in
      // `runMemoryLoopOnce` before this caller is built.
      let resolved: Awaited<ReturnType<WorkbenchServer["resolveOneShotModel"]>>;
      try {
        resolved = await this.resolveOneShotModel(bot);
      } catch (error) {
        // PR #20: no alive host (all released) is NOT no_model — the
        // engine records this exact reason as `failed`, the cursor
        // stays put, and NO backoff is armed, so the next tick (with
        // a newly registered alive host) retries immediately.
        if (error instanceof SessionHostUnavailableError) throw error;
        resolved = null;
      }
      if (resolved === null) {
        // Headless with neither host nor runner AND no model anywhere:
        // still the explicit `no_model` failure with NO session made
        // (PR #14 §1.2), cursor untouched by the engine's failed path.
        this.noteReflectionNoModel(bot.botId, at);
        throw new ReflectionNoModelError();
      }
      this.reflectionNoModelBackoffUntil.delete(bot.botId);
      try {
        return await this.runReflectionViaOneShot(bot, input, resolved);
      } catch (error) {
        if (WorkbenchServer.isNoModelError(error)) {
          this.noteReflectionNoModel(bot.botId, at);
        }
        throw error;
      }
    };
  }

  private async runReflectionViaOneShot(
    bot: BotRecord,
    input: ReflectionModelInput,
    resolved: { hostModel: string | SessionModelChoice; runnerModel: string; label: string },
  ): Promise<ReflectionModelOutput | null> {
    const runner = this.runReflectionOneShotOption;
    if (!runner && !this.resolveSessionHost()?.makeWorkspace) {
      // PR #20: a model resolved but every host is released — that
      // is "session host unavailable", not a headless skip: fail
      // with the unavailable reason (no backoff, cursor untouched)
      // so the next tick retries once an alive host registers.
      // (A server that never had a host keeps the historical
      // headless `skipped`-from-null behaviour below.)
      if (!sessionHostContext.getStore() && this.hasKnownDeadSessionHost()) {
        throw new SessionHostUnavailableError();
      }
      // A model resolved but no host/runner can execute it headlessly:
      // the engine records `skipped` from this null, cursor untouched.
      // (With a host present this branch is unreachable.)
      return null;
    }
    const prompt = buildReflectionPrompt(input);
    const requestId = `reflect:${bot.botId}:${randomUUID()}`;
    const text = runner
      ? await runner({ bot, model: resolved.runnerModel, prompt, requestId })
      : await this.runHostOneShot(bot, { model: resolved.hostModel, prompt, requestId });
    if (text === null || text.trim().length === 0) return null;
    return parseReflectionOneShotOutput(text);
  }

  /**
   * The default one-shot runner over the resolved `SessionHost`: a
   * fresh blank session (named per attempt, never the Bot's bound
   * session, so its transcript is fully isolated from the primary
   * chat), one `SessionControl.send` with a unique request id, then
   * a poll of `answer()` for the plugin-authored reply. PR #14 §1:
   * a terminal submission/generation failure (`reason: "no_model"`
   * or any failed/stopped run) exits the poll IMMEDIATELY with the
   * real reason — never the 120s timeout — and the made session is
   * ALWAYS archived in `finally` (success, failure, and timeout
   * alike), so no orphan one-shot sessions remain. Returns `null`
   * when no host is resolvable; throws on timeout/protocol failure
   * so reflection records `failed` and keeps its cursor.
   */
  private async runHostOneShot(
    bot: BotRecord,
    input: { model: string | SessionModelChoice | null; prompt: string; requestId: string },
  ): Promise<string | null> {
    // PR #20: run against an alive host with released-host rotation
    // (background) — a manual per-call host stays pinned inside
    // `withAliveSessionHost`. No-host-ever keeps the historical
    // `null` (headless skip); known-dead hosts surface as
    // `SessionHostUnavailableError` from the helper instead.
    try {
      return await this.withAliveSessionHost(
        (host) => this.runHostOneShotWithHost(bot, input, host),
        {
          onReleased: (error) => {
            this.lastMemoryLoopError = new Error(
              `session host released (${errorMessage(error)}); poisoned and rotating to next alive host`,
            );
          },
        },
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "No session host configured"
      ) {
        return null;
      }
      throw error;
    }
  }

  /** One one-shot attempt pinned to `host` (rotation lives in `runHostOneShot`). */
  private async runHostOneShotWithHost(
    bot: BotRecord,
    input: { model: string | SessionModelChoice | null; prompt: string; requestId: string },
    host: SessionHost,
  ): Promise<string | null> {
    if (!host.makeWorkspace) return null;
    if (typeof host.sessionControl !== "function") {
      throw new Error("Reflection one-shot unavailable: session host has no session control");
    }
    const workspace = this.store.getWorkspace(bot.workspaceId);
    if (!workspace) throw new Error(`Unknown workspace for reflection bot: ${bot.workspaceId}`);
    const startedAt = Date.now();
    const made = await host.makeWorkspace({
      name: `workbench-reflect-${bot.botId}-${randomUUID().slice(0, 8)}`,
      model: input.model,
      location: workspace.dir,
      shared: false,
    });
    try {
      const control = host.sessionControl(made.sessionId);
      if (!control) {
        throw new Error(`Reflection one-shot unavailable: no session control for ${made.sessionId}`);
      }
      await control.send({
        text: input.prompt,
        author: workbenchSessionAuthor(),
        requestId: input.requestId,
      });
      const deadline = startedAt + this.reflectionOneShotTimeoutMs;
      for (;;) {
        const answer = await control.answer({ entries: 20 });
        const failure = sessionControlTerminalFailure(answer);
        if (failure !== null) {
          throw new ReflectionOneShotFailureError(failure, made.sessionId);
        }
        const match = [...(answer.answers ?? [])]
          .reverse()
          .find((record) => reflectionAnswerMatches(record, startedAt));
        if (match && answer.state === "idle") return match.text;
        if (Date.now() >= deadline) {
          throw new Error(
            `Reflection one-shot timed out after ${this.reflectionOneShotTimeoutMs}ms waiting for session ${made.sessionId}`,
          );
        }
        await sleepMs(REFLECTION_ONE_SHOT_POLL_MS);
      }
    } finally {
      await this.archiveOneShotSession(host, made.sessionId);
    }
  }

  /**
   * Archive one made one-shot session (PR #14 §1.4). Best-effort by
   * design: an archive failure is recorded on `lastMemoryLoopError`
   * (loud, never silent) but never masks the one-shot's own result,
   * success or failure. Hosts without `archiveSession` cannot retire
   * sessions through this port.
   */
  private async archiveOneShotSession(host: SessionHost, sessionId: string): Promise<void> {
    if (typeof host.archiveSession !== "function") return;
    try {
      await host.archiveSession(sessionId);
    } catch (error) {
      this.lastMemoryLoopError = error instanceof Error ? error : new Error(errorMessage(error));
    }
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
      case "memory_read": {
        const window = memory.memory_read(input as MemoryReadInput);
        // PR #19 §4.1: returning a terminal delegation's result event
        // to its owning Bot accounts for that completion (list-mode
        // check and memory_search must NOT mark delivered).
        const returnedIds = new Set((window.events ?? []).map((event) => event.id));
        if (returnedIds.size > 0) {
          for (const delegation of memory.listDelegations({ botId: bot.botId, limit: 1000 })) {
            if (
              delegation.result_event !== null &&
              delegation.delivered === 0 &&
              (delegation.status === "done" || delegation.status === "failed" || delegation.status === "stopped") &&
              returnedIds.has(delegation.result_event)
            ) {
              memory.markDelegationDelivered(delegation.exec_id);
            }
          }
        }
        return window;
      }
      case "memory_episodes":
        return memory.memory_episodes(input as ListEpisodesInput);
      case "memory_query":
        return memory.memory_query(input as MemoryQueryInput);
      case "memory_bookmark":
        return this.bookmark(memory, bot, input as MemoryBookmarkInput);
    }
    throw new Error(`Unknown memory tool: ${tool}`);
  }

  /**
   * PR-12 event capture (worker → server, sole writer): append the
   * Bot session's real user/Bot messages and tool calls/results to
   * `events.sqlite`. Every row is secret-redacted by the memory
   * core and deduped by its idempotency key, so the worker may
   * re-send its whole visible history on every request without
   * ever duplicating a row (streaming chunks, reconnects, restarts,
   * repeated hooks). Bot/workspace/session identity always comes
   * from the registry resolution of `sessionId`, never from the
   * payload. Malformed entries are counted `skipped`, not fatal.
   */
  async captureEvents(sessionId: string, input: CaptureBotEventsInput): Promise<CaptureBotEventsResult> {
    const { bot, memory } = this.memoryForSession(sessionId);
    const events = Array.isArray(input?.events) ? input.events : [];
    let captured = 0;
    let duplicates = 0;
    let skipped = 0;
    const eventIds: number[] = [];
    for (const event of events.slice(0, CAPTURE_BATCH_LIMIT)) {
      if (event === null || typeof event !== "object") {
        skipped += 1;
        continue;
      }
      const actor = event.actor;
      const kind = event.kind;
      if (
        (actor !== "user" && actor !== "bot") ||
        (kind !== "message" && kind !== "tool_call" && kind !== "tool_result") ||
        typeof event.content !== "string" ||
        event.content.trim().length === 0
      ) {
        skipped += 1;
        continue;
      }
      const content: string = event.content;
      const ts =
        typeof event.ts === "string" && Number.isFinite(Date.parse(event.ts)) ? event.ts : undefined;
      let dedupeKey =
        typeof event.dedupeKey === "string" && event.dedupeKey.trim().length > 0
          ? event.dedupeKey.trim().slice(0, 256)
          : null;
      if (dedupeKey === null) {
        dedupeKey = `auto:${createHash("sha256")
          .update(`${sessionId}|${actor}|${kind}|${ts ?? ""}|${content}`)
          .digest("hex")}`;
      }
      const existing = memory.findEventByDedupeKey(dedupeKey);
      if (existing) {
        duplicates += 1;
        eventIds.push(existing.id);
        continue;
      }
      const meta = sanitizeCaptureMeta(event.meta);
      const record = memory.append({
        actor,
        kind,
        content,
        sessionId: bot.sessionId ?? sessionId,
        dedupeKey,
        ...(ts !== undefined ? { ts } : {}),
        ...(meta !== undefined ? { meta } : {}),
      });
      captured += 1;
      eventIds.push(record.id);
    }
    return { captured, duplicates, skipped, eventIds };
  }

  async evaluateSteward(sessionId: string, input: StewardInput): Promise<StewardDecision> {
    const { bot, memory } = this.memoryForSession(sessionId);
    const enrichment = this.handoffEnrichment(memory);
    return this.stewardFor(bot.botId).decide({
      ...enrichment,
      ...input,
      // Verbatim conventions always come fresh from disk (PR-13).
      verbatimConventions: enrichment.verbatimConventions,
      botId: bot.botId,
      sessionId,
    });
  }

  /**
   * PR #14 §4.5: backfill the current part's `start_entry` from the
   * worker's first readable durable entries (part 1's anchor cannot
   * exist when the session is created). First write wins.
   */
  async recordPartStartEntry(
    sessionId: string,
    input: RecordPartStartEntryInput,
  ): Promise<BotSessionRecord> {
    const { memory } = this.memoryForSession(sessionId);
    this.requireBotSession(memory, sessionId);
    const startEntry = typeof input?.startEntry === "string" ? input.startEntry : "";
    if (startEntry.trim().length === 0) {
      throw new TypeError("recordPartStartEntry requires a non-empty startEntry");
    }
    memory.recordPartStartEntry(startEntry);
    return this.requireBotSession(memory, sessionId);
  }

  /** PR-13: persist the worker's latest context-occupancy estimate for the header snapshot. */
  async reportContextUsage(
    sessionId: string,
    input: ReportContextUsageInput,
  ): Promise<BotSessionRecord> {
    const { memory } = this.memoryForSession(sessionId);
    this.requireBotSession(memory, sessionId);
    return memory.recordContextUsage({
      contextTokens: input?.contextTokens ?? null,
      windowTokens: input?.windowTokens ?? null,
    });
  }

  /**
   * PR-13: deterministic tool-layer prohibition check, resolved by
   * the calling session's Bot. Reads the three convention layers
   * fresh from disk on every call and appends the redacted audit
   * event (`tool_prohibition_blocked`) when a call is blocked.
   */
  async checkToolProhibition(
    sessionId: string,
    input: ToolProhibitionInvocation,
  ): Promise<ProhibitionVerdict> {
    try {
      const { bot, memory } = this.memoryForSession(sessionId);
      return memory.checkToolProhibition(this.withResolvedGitBranch(bot.workspaceId, input ?? {}), {
        sessionId,
      });
    } catch (error) {
      if (!(error instanceof Error) || !/^Unknown bot session\b/.test(error.message)) throw error;
      // PR-13 execution sessions are not registered Bots: resolve the
      // delegating Bot through its delegation row so the Bot's (and
      // its workspace's) conventions still gate the agent's tools,
      // with the audit event recorded under the execution session.
      for (const bot of this.store.listBots()) {
        if (bot.sessionId === null) continue;
        const { memory } = this.memoryFor(bot.botId);
        const row = memory
          .listDelegations({ limit: 100 })
          .find((candidate) => candidate.exec_session === sessionId);
        if (row) {
          return memory.checkToolProhibition(
            this.withResolvedGitBranch(row.workspace_id, input ?? {}),
            { sessionId },
          );
        }
      }
      throw error;
    }
  }

  /**
   * Fill `currentBranch` from the workspace repo's `.git/HEAD` when a
   * `git commit` invocation doesn't carry one (QA Round 1 P2-6): a
   * fast synchronous file read, zero process spawn. Only consulted
   * for commit-shaped commands; detached HEAD or an unreadable repo
   * leaves the branch unknown (the evaluator then cannot judge the
   * commit rule — never guesses).
   */
  private withResolvedGitBranch(
    workspaceId: string,
    input: ToolProhibitionInvocation,
  ): ToolProhibitionInvocation {
    if (input.currentBranch != null) return input;
    const command =
      input.command ??
      (typeof input.args?.command === "string"
        ? input.args.command
        : typeof input.args?.cmd === "string"
          ? input.args.cmd
          : typeof input.args?.input === "string"
            ? input.args.input
            : undefined);
    if (command === undefined || !/\bgit\s+(?:-\S+\s+)*commit\b/.test(command)) return input;
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) return input;
    const branch = resolveGitHeadBranch(workspace.dir);
    return branch !== undefined ? { ...input, currentBranch: branch } : input;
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
    // Structured, language-neutral episode summary (QA Round 1 P2-4):
    // the full checkpoint text lives in the event above; the summary
    // the UI renders carries only coordinates, never a localized
    // string that would leak across the 中/EN switch.
    const beforeCompaction = this.requireBotSession(memory, bot.botId);
    const episode = memory.createEpisode({
      kind: "chat_segment",
      title: "Compaction checkpoint",
      summary: `part ${beforeCompaction.part} · epoch ${beforeCompaction.epoch} → ${beforeCompaction.epoch + 1} · compaction ${beforeCompaction.compactions + 1} · [#e${event.id}]`,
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
    // Structured, language-neutral episode summary (QA Round 1 P2-4):
    // coordinates only — the full handoff lives in the event above
    // and in `parts.handoff`, never in the UI-rendered summary.
    const episode = memory.createEpisode({
      kind: "chat_segment",
      title: "Part rollover",
      summary: `part ${operation.expected_part} → ${operation.expected_part + 1} · epoch ${operation.expected_epoch} → ${operation.expected_epoch + 1} · [#e${event.id}]`,
      startEventId: event.id,
      endEventId: event.id,
      sessionId,
    });
    // `applyDecision` for `switch` advances part + epoch and clears any
    // persisted `pending_rollover` in the same transaction. The new
    // part's base is the post-reset context size: the handoff pack
    // estimate the next epoch starts from (PR-13). Entry anchors come
    // from the executing worker (QA Round 1 P2-5).
    this.stewardFor(bot.botId).applyDecision(input.decision, {
      episodeId: episode.id,
      // PR #14 §4.2: the worker's post-rollover measurement wins over
      // the handoff-pack estimate when it could read the fresh context.
      tokensAfter:
        input.tokensAfter != null && Number.isFinite(input.tokensAfter) && input.tokensAfter >= 0
          ? Math.floor(input.tokensAfter)
          : estimateTokens(handoff),
      ...(input.endEntry != null ? { endEntry: input.endEntry } : {}),
      ...(input.startEntry != null ? { startEntry: input.startEntry } : {}),
    });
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
    // PR #19: validate/normalise the optional sub-agent name BEFORE
    // anything is persisted (a non-string name throws with no row and
    // no brief event written).
    const delegationName = normalizeDelegationName(input.name);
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
    const session = this.requireBotSession(memory, bot.botId);
    const botSession = bot.sessionId ?? sessionId;

    // PR-13 deterministic prohibition enforcement, before anything is
    // persisted or dispatched: a brief targeting a forbidden path (or
    // otherwise matching a hard convention) is blocked here, with the
    // audit event written by the check itself.
    const prohibition = memory.checkToolProhibition(
      { toolName: "delegate_to_agent", text: brief, args: { brief } },
      { sessionId: botSession },
    );
    if (prohibition.blocked) {
      throw new Error(prohibition.message);
    }

    // PR #18 §5: resolve the model BEFORE persisting the brief —
    // explicit → workspace role default (research uses the dev
    // default) → bot.mainModel → parent session's selected choice
    // (raw object through to the host) → no_model. The resolved label
    // (+ choice object) is stored in the brief meta so crash recovery
    // reuses exactly the same model.
    const resolvedModel = await this.resolveDelegationModel(bot, workspace, role, explicitModel);

    // PR-13 lifecycle logging: the dispatch-start `agent_task` event
    // carries scope/workspace/bot/session, is secret-redacted by the
    // append path, and dedupes on (session, exec_id) so a retried
    // dispatch can never double-log the same task.
    const execId = `exec-${randomUUID()}`;
    const briefEvent = memory.append({
      actor: "bot",
      kind: "agent_task",
      content: brief,
      sessionId: botSession,
      workspaceId,
      scope: "bot",
      dedupeKey: `agent_task:${botSession}:${execId}`,
      meta: {
        exec_id: execId,
        role,
        workspaceId,
        ...(delegationName !== null ? { name: delegationName } : {}),
        model: resolvedModel?.label ?? null,
        ...(resolvedModel !== null && typeof resolvedModel.hostModel === "object"
          ? { modelChoice: resolvedModel.hostModel }
          : {}),
        ...(resolvedModel === null ? { noModel: true } : {}),
      },
    });
    const delegation = memory.createDelegation({
      execId,
      botId: bot.botId,
      botSession,
      workspaceId,
      role,
      briefEvent: briefEvent.id,
      dispatchedPart: session.part,
      name: delegationName,
    });
    if (resolvedModel === null) {
      // Fail cleanly: terminal `failed` row, NO execution session is
      // created for a delegation that cannot run.
      const reason =
        "no_model: no resolvable delegation model (explicit model, workspace role default, bot mainModel, and parent session selection are all unavailable)";
      this.delegationErrors.set(execId, reason);
      const finished = memory.finishDelegation(execId, {
        status: "failed",
        content: reason,
        title: `Delegation ${execId} failed`,
        summary: conciseDelegationSummary(reason),
      });
      const current = finished.delegation ?? memory.getDelegation(execId) ?? delegation;
      return this.delegationView(memory, current, reason);
    }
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
    if (args.includeArchived !== undefined && typeof args.includeArchived !== "boolean") {
      throw new TypeError("check_delegation includeArchived must be a boolean");
    }
    const execId = args.execId != null && String(args.execId).trim().length > 0 ? String(args.execId).trim() : null;
    if (execId !== null) {
      const delegation = memory.getDelegation(execId);
      if (!delegation || delegation.bot_id !== bot.botId) {
        return { delegation: null, delegations: [] };
      }
      // PR #19 §4.1: the owning Bot observing a terminal completion by
      // id accounts for it — the reconciler must not also push the
      // notice. (List mode below deliberately never marks delivered;
      // archived rows are always returned in id mode.)
      if (delegation.status === "done" || delegation.status === "failed" || delegation.status === "stopped") {
        memory.markDelegationDelivered(execId);
      }
      const view = this.delegationView(memory, memory.getDelegation(execId) ?? delegation);
      return { delegation: view, delegations: [view] };
    }
    const limit =
      args.limit == null ? 20 : Math.max(1, Math.min(100, Math.floor(Number(args.limit)) || 20));
    const delegations = memory
      .listDelegations({ botId: bot.botId, limit, ...(args.includeArchived === true ? {} : { archived: false }) })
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

  /**
   * `archive_delegation` (PR #19), scoped to the calling Bot: archive
   * one of its TERMINAL delegations. Idempotent — re-archiving returns
   * the current view with the original `archivedAt`. An active
   * delegation is refused by name; another Bot's row reads unknown.
   * History stays readable afterwards (nothing is deleted).
   */
  async archiveDelegation(sessionId: string, input: ArchiveDelegationInput): Promise<DelegationResult> {
    const { bot, memory } = this.memoryForSession(sessionId);
    const execId = input?.execId != null ? String(input.execId).trim() : "";
    if (execId.length === 0 || typeof input?.execId !== "string") {
      throw new TypeError("archive_delegation requires a non-empty execId");
    }
    return this.archiveDelegationInMemory(memory, bot.botId, execId);
  }

  /** Shared archive logic for the worker bridge and the UI bridge. */
  private archiveDelegationInMemory(memory: Memory, botId: string, execId: string): DelegationResult {
    const delegation = memory.getDelegation(execId);
    if (!delegation || delegation.bot_id !== botId) {
      throw new Error(`Unknown delegation for this bot: ${execId}`);
    }
    if (delegation.status === "creating" || delegation.status === "running") {
      throw new Error(
        `Cannot archive delegation ${execId}: it is still ${delegation.status}. Wait for it to finish or cancel it first.`,
      );
    }
    const result = memory.archiveDelegation(execId);
    const current = result?.record ?? memory.getDelegation(execId) ?? delegation;
    return this.delegationView(memory, current);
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
    // PR #19 §1.5: one executions array — the newest unarchived window
    // PLUS the newest archived window, so archived rows never displace
    // recent unarchived ones (and an opened archived sub-agent stays
    // viewable for its transcript).
    const toExecView = (row: DelegationRecord): WorkbenchBotView["executions"][number] => ({
      execId: row.exec_id,
      execSession: row.exec_session,
      role: row.role,
      status: row.status,
      delivered: row.delivered !== 0,
      createdAt: row.created_at,
      endedAt: row.ended_at ?? null,
      name: row.name ?? null,
      model: this.delegationModelLabel(memory, row),
      archivedAt: row.archived_at ?? null,
    });
    const executions = [
      ...memory
        .listDelegations({ limit: SNAPSHOT_EXECUTIONS_PER_BOT, archived: false })
        .map(toExecView),
      ...memory
        .listDelegations({ limit: SNAPSHOT_ARCHIVED_EXECUTIONS_PER_BOT, archived: true })
        .map(toExecView),
    ];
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
    // Occupancy preference (PR-13): host usage source → worker's last
    // reported estimate → steward base. The window mirrors it: source
    // report → worker report → configured source → the steward
    // default window (128K, the RFC fallback when a model declares
    // none). Only with NO token figure at all does the header stay
    // honestly unknown.
    let report: BotContextUsageReport | undefined;
    if (this.contextUsage) {
      try {
        report = normalizeUsageReport(await this.contextUsage(bot));
      } catch {
        report = undefined;
      }
    }
    const contextTokens: number | null =
      report?.contextTokens ??
      session.last_context_tokens ??
      (session.base_tokens > 0 ? session.base_tokens : null);
    // One host read serves both the real model window (PR #14 §4.2)
    // and the effective session model (PR #15): the Session panel's
    // Model row shows the configured `mainModel` when set, else the
    // bound session's composer-selected model — never `(none)` while
    // the session has a usable selection, mirroring the Memory tab's
    // effective reflection model.
    // PR #20: an all-hosts-released read degrades to "cannot tell"
    // here (the header still renders from stored figures) instead
    // of failing the RPC; the released hosts stay poisoned.
    const modelInfo = await this.sessionModelInfoFor(bot).catch(() => undefined);
    const hostWindow = modelInfo?.contextWindow;
    const sessionChoice = normalizeSessionModelChoice(modelInfo?.choice);
    const effectiveModel: string | null =
      typeof bot.mainModel === "string" && bot.mainModel.trim().length > 0
        ? bot.mainModel
        : sessionChoice !== null
          ? `${sessionChoice.provider}/${sessionChoice.model}`
          : null;
    const windowTokens: number | null =
      (hostWindow != null && Number.isFinite(hostWindow) && hostWindow > 0
        ? Math.floor(hostWindow)
        : undefined) ??
      report?.windowTokens ??
      session.last_context_window_tokens ??
      (await this.resolveContextWindowTokens(bot)) ??
      (contextTokens !== null ? STEWARD_DEFAULTS.windowTokens : null);
    const usableTokens: number | null =
      report?.usableTokens ??
      (windowTokens !== null ? usableTokensFromWindow(windowTokens) : null);
    const closedParts = memory.listParts(20).filter((part) => part.ended_at !== null);
    const lastClosed = closedParts[closedParts.length - 1];
    return {
      botId: bot.botId,
      workspaceId: bot.workspaceId,
      sessionId: bot.sessionId ?? sessionId,
      part: session.part,
      epoch: session.epoch,
      contextTokens,
      usableTokens,
      // Occupancy is measured against the model WINDOW (PR-13:
      // `28% · 28K / 100K`); the usable budget is the fallback base
      // only when no window is known.
      percent:
        contextTokens !== null && (windowTokens ?? usableTokens) !== null
          ? Math.min(
              100,
              Math.round((contextTokens / (windowTokens ?? usableTokens ?? 1)) * 100),
            )
          : null,
      pendingRollover: session.pending_rollover != null,
      windowTokens,
      compactions: session.compactions,
      pendingCompaction: session.pending_compaction != null,
      // Structured reason CODE (QA Round 3 P2): the UI localizes it
      // through the catalog; raw decision prose never reaches either locale.
      lastRolloverReason: rolloverReasonCode(lastClosed?.reason),
      effectiveModel,
    };
  }

  /**
   * UI rollover request, scoped by the Bot's session: claims the
   * pending steward operation, then WAKES the session worker
   * (QA Round 2/3: Pi Roam stops idle session workers after ~5
   * minutes, so a worker-internal timer alone can never execute a
   * rollover on a dormant worker; and the wake must HOLD
   * `SessionStart` until the rollover completes, or Pi Roam tears
   * the just-woken worker down mid-work). The wake runs in the
   * background (`wakeInFlight`) so the request returns promptly;
   * the UI poll observes completion. Wake failures are recorded on
   * `lastWakeError`, never thrown into the request.
   */
  async requestBotRolloverForSession(
    sessionId: string,
    reason = "manual",
  ): Promise<BotSessionRecord> {
    const { bot } = this.memoryForSession(sessionId);
    const record = this.requestBotRollover(
      bot.botId,
      reason && reason.trim().length > 0 ? reason : "manual",
    );
    void this.wakeBotWorker(bot);
    return record;
  }

  /** Last worker-wake failure, for surfacing/diagnosis (QA Round 2). */
  lastWakeError: Error | null = null;

  /** In-flight worker wake (held `SessionStart` until completion/timeout). */
  wakeInFlight: Promise<void> | null = null;

  /**
   * Start the Bot session's worker host if stopped and HOLD it
   * until the pending steward work clears (QA Round 3 P1 #1), via
   * the host adapter's `wakeSession` (real Pi Roam:
   * `root.get(SessionStart, {session})` kept inside the root scope
   * while polling the completion predicate). No-op when the host
   * cannot wake or the Bot has no session; failures land on
   * `lastWakeError` instead of throwing.
   */
  async wakeBotWorker(bot: BotRecord): Promise<void> {
    const sessionId = bot.sessionId;
    if (sessionId === null) return;
    const { memory } = this.memoryFor(bot.botId);
    const isComplete = (): boolean => {
      const session = memory.getBotSession();
      return session != null && session.pending_rollover == null && session.pending_compaction == null;
    };
    let run!: Promise<void>;
    run = (async (): Promise<void> => {
      // PR #20: wake through the alive-host rotation — a released
      // newest host is poisoned and the wake retries on the next
      // alive host (a manual per-call wake stays pinned). A host
      // that cannot wake is a no-op success, as before.
      let releasedDiagnostic: Error | null = null;
      try {
        await this.withAliveSessionHost(
          async (host) => {
            if (typeof host.wakeSession !== "function") return;
            await host.wakeSession(sessionId, isComplete, {
              timeoutMs: DEFAULT_WAKE_TIMEOUT_MS,
              pollMs: DEFAULT_WAKE_POLL_MS,
            });
          },
          {
            onReleased: (error) => {
              releasedDiagnostic = new Error(
                `session host released (${errorMessage(error)}); poisoned and rotating to next alive host`,
              );
              this.lastIdleSweepError = releasedDiagnostic;
            },
          },
        );
        this.lastWakeError = releasedDiagnostic;
      } catch (error) {
        if (error instanceof Error && error.message === "No session host configured") {
          // Headless: no host can wake — historical no-op.
          this.lastWakeError = releasedDiagnostic;
          return;
        }
        this.lastWakeError = error instanceof Error ? error : new Error(String(error));
      } finally {
        if (this.wakeInFlight === run) this.wakeInFlight = null;
      }
    })();
    this.wakeInFlight = run;
    await run;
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

  private episodeTimelineEntry(episode: EpisodeRecord): EpisodeTimelineEntry {
    return {
      id: episode.id,
      kind: episode.kind,
      title: episode.title,
      summary: episode.summary,
      ts: episode.ts,
      startEventId: episode.start_event_id,
      endEventId: episode.end_event_id,
    };
  }

  /** The cognition panel: current text, the newest 5 history versions, pending checks, timeline, reflection status. */
  async cognitionPanel(botId: string): Promise<CognitionPanelView> {
    const { bot, memory } = this.memoryFor(botId);
    const names = memory.listCognitionHistory().slice(-MAX_HISTORY_SHOWN).reverse();
    return {
      botId,
      current: memory.readCognition(),
      history: names.map((name) => ({ name, content: memory.readCognitionHistoryEntry(name) })),
      pendingChecks: memory.readPendingChecks(),
      episodes: memory.episodeTimeline({ limit: 50 }).map((episode) => this.episodeTimelineEntry(episode)),
      reflectionStatus: await this.reflectionStatusViewFor(bot, memory),
    };
  }

  /**
   * Manual cognition save (UI bridge only): the replaced version is
   * archived to `cognition.history/` (newest 5 kept) under the
   * cognition lock, and the change rides the PR-11 delta tail.
   */
  async saveCognition(botId: string, content: string): Promise<SaveCognitionResult> {
    if (typeof content !== "string") throw new TypeError("saveCognition requires string content");
    const { bot, memory } = this.memoryFor(botId);
    const rewrite = memory.saveCognition(content);
    const event = memory.append({
      actor: "user",
      kind: "cognition_saved",
      content: `Cognition saved by the user (${rewrite.content.length} chars)`,
      sessionId: bot.sessionId ?? botId,
      meta: { botId },
    });
    return { botId, content: rewrite.content, eventId: event.id, panel: await this.cognitionPanel(botId) };
  }

  /**
   * Approve/dismiss one pending check (UI bridge ONLY — there is
   * deliberately no model-side equivalent, so no Bot tool can ever
   * write `conventions.md`). Approving a proposal appends the
   * (possibly tweaked) wording with its `[#e<id>]` anchor to the
   * chosen layer; the next Bot request re-reads the layer files,
   * so the convention applies from the next request on.
   */
  async resolvePendingCheck(
    botId: string,
    input: ResolvePendingCheckInput,
  ): Promise<ResolvePendingCheckResult> {
    if (!input || typeof input !== "object") throw new TypeError("resolvePendingCheck requires an input object");
    const checkId = typeof input.checkId === "string" ? input.checkId.trim() : "";
    if (checkId.length === 0) throw new TypeError("resolvePendingCheck requires a non-empty checkId");
    if (input.action !== "approve" && input.action !== "dismiss") {
      throw new RangeError(`resolvePendingCheck action must be approve or dismiss, got: ${String(input.action)}`);
    }
    const layer =
      input.layer === "global" || input.layer === "workspace" || input.layer === "bot"
        ? input.layer
        : input.layer == null
          ? undefined
          : (() => {
              throw new RangeError(
                `Unknown conventions layer: ${String(input.layer)} (expected global, workspace, or bot)`,
              );
            })();
    const { bot, memory } = this.memoryFor(botId);
    let check;
    let appended = false;
    if (input.action === "dismiss") {
      check = memory.dismissPendingCheck(checkId);
    } else {
      const resolution = memory.approvePendingCheck(checkId, {
        ...(layer !== undefined ? { layer } : {}),
        ...(typeof input.text === "string" ? { text: input.text } : {}),
      });
      check = resolution.check;
      appended = resolution.appended;
    }
    memory.append({
      actor: "user",
      kind: "pending_check_resolved",
      content: `Pending check ${input.action === "approve" ? "approved" : "dismissed"} by the user (${checkId})`,
      sessionId: bot.sessionId ?? botId,
      meta: {
        botId,
        checkId,
        action: input.action,
        ...(check.resolvedLayer ? { layer: check.resolvedLayer } : {}),
      },
    });
    return { botId, check, appended, panel: await this.cognitionPanel(botId) };
  }

  /** The episode timeline (UI bridge): episodes newest first. */
  async episodeTimeline(botId: string): Promise<EpisodeTimelineView> {
    const { memory } = this.memoryFor(botId);
    return {
      botId,
      episodes: memory.episodeTimeline({ limit: 100 }).map((episode) => this.episodeTimelineEntry(episode)),
    };
  }

  /** The raw events inside one episode (UI bridge, timeline expand). */
  async episodeEvents(botId: string, episodeId: string): Promise<EpisodeEventsView> {
    const parsed = Number(episodeId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new TypeError(`episodeId must be a positive integer, got: ${String(episodeId)}`);
    }
    const { memory } = this.memoryFor(botId);
    const events = memory.episodeEvents(parsed);
    if (events === undefined) throw new Error(`Unknown episode: ${parsed}`);
    return { botId, episodeId: parsed, events };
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
        // PR #19: archived worker rows never surface here (this list
        // feeds no archived UI); named rows title by their name.
        for (const row of memory.listDelegations({ limit: SNAPSHOT_EXECUTIONS_PER_BOT, archived: false })) {
          items.push({
            recordId: row.exec_id,
            kind: "worker",
            workspaceId: workspace.workspaceId,
            sessionId: row.exec_session,
            title: row.name ?? row.exec_id,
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

  /**
   * PR #19: archive one of a Bot's delegations from the browser UI
   * (the tasks panel), by bot id — the UI-bridge twin of the
   * session-scoped worker-bridge `archiveDelegation`. Unlike cancel,
   * archiving needs no session control, so an unbound Bot is fine.
   */
  async archiveDelegationForBot(botId: string, execId: string): Promise<DelegationResult> {
    const { memory } = this.memoryFor(botId);
    const target = typeof execId === "string" ? execId.trim() : "";
    if (target.length === 0) {
      throw new TypeError("archive_delegation requires a non-empty execId");
    }
    return this.archiveDelegationInMemory(memory, botId, target);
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
    // PR #20: released-host rotations during this sweep leave a
    // diagnostic on `lastReconcileError` even when they succeed.
    this.reconcileReleasedDiagnostic = null;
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
    this.lastReconcileError = firstError
      ? new Error(firstError.error ?? "reconciliation error")
      : this.reconcileReleasedDiagnostic;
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
        const execSession = current.exec_session;
        let answer: SessionControlAnswerResult;
        try {
          // PR #20: the status read rotates past a released host
          // (poison + retry once on the next alive host); a
          // non-released answer() failure keeps the historical
          // transient-failure outcome below.
          answer = await this.withAliveSessionHost(
            async (host) => {
              const control = host.sessionControl?.(execSession);
              if (!control) {
                throw new Error(`No session control for execution session: ${execSession}`);
              }
              return control.answer({ entries: 100 });
            },
            {
              onReleased: (error) => {
                const diagnostic = new Error(
                  `session host released (${errorMessage(error)}); poisoned and rotating to next alive host`,
                );
                this.reconcileReleasedDiagnostic = diagnostic;
                this.lastReconcileError = diagnostic;
              },
            },
          );
        } catch (error) {
          // A thrown answer() is a transient host failure, not a run
          // outcome: leave the row `running` for the next sweep.
          const message =
            error instanceof Error && error.message === "No session host configured"
              ? `No session control for execution session: ${execSession}`
              : errorMessage(error);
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
        // PR #19: a busy-deferred (or just-observed) delivery returns
        // null WITHOUT flipping `delivered` — report it honestly as
        // unchanged rather than delivered.
        if (current.delivered !== 1) return outcome("unchanged", null);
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
    const run = sessionControlRunKind(answer);
    const reason = sessionControlAnswerReason(answer).toLowerCase();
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

  /**
   * PR #20: dispatch through the alive-host rotation. The body
   * rethrows released-handle failures (instead of returning them as
   * a failure string) so the wrapper can poison the failing host
   * and retry the whole dispatch — same deterministic exec-session
   * name and `requestId = exec_id`, so no duplicate session/send —
   * on the next alive host, once per distinct host. When no host
   * remains, the row stays `creating` with the unavailable reason
   * recorded (never a terminal `no_model` for want of a host).
   */
  private async runDispatchDelegation(memory: Memory, delegation: DelegationRecord): Promise<string | null> {
    try {
      return await this.withAliveSessionHost(
        async () => this.runDispatchDelegationOnce(memory, delegation),
        {
          onReleased: (error) => {
            const diagnostic = new Error(
              `session host released (${errorMessage(error)}); poisoned and rotating to next alive host`,
            );
            this.reconcileReleasedDiagnostic = diagnostic;
            this.lastReconcileError = diagnostic;
          },
        },
      );
    } catch (error) {
      const message =
        error instanceof Error && error.message === "No session host configured"
          ? delegation.exec_session === null
            ? "No session host configured; cannot create an execution session"
            : `No session control for execution session: ${delegation.exec_session}`
          : errorMessage(error);
      this.delegationErrors.set(delegation.exec_id, message);
      return message;
    }
  }

  private async runDispatchDelegationOnce(memory: Memory, delegation: DelegationRecord): Promise<string | null> {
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
          const model = await this.resolvedModelForDelegation(memory, current, bot, workspace);
          if (model === null) {
            // PR #18 §5: no resolvable model — terminal-fail the row
            // instead of creating a session that cannot run.
            const reason =
              "no_model: no resolvable delegation model (explicit model, workspace role default, bot mainModel, and parent session selection are all unavailable)";
            this.delegationErrors.set(current.exec_id, reason);
            try {
              memory.finishDelegation(current.exec_id, {
                status: "failed",
                content: reason,
                title: `Delegation ${current.exec_id} failed`,
                summary: conciseDelegationSummary(reason),
              });
            } catch {
              // A raced cancel/terminal wins; the reason still surfaces.
            }
            return reason;
          }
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
      // PR-13: re-judge against the CURRENT conventions at dispatch
      // time (a recovered row dispatches under today's files, not the
      // ones from when its brief was written).
      const prohibition = memory.checkToolProhibition(
        { toolName: "delegate_to_agent", text: briefEvent.content, args: { brief: briefEvent.content } },
        { sessionId: current.bot_session },
      );
      if (prohibition.blocked) throw new Error(prohibition.message);
      await control.send({
        text: this.delegationDispatchText(memory, current, briefEvent.content),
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
      // Released-handle failures rethrow to the rotation wrapper
      // (poison + retry on the next alive host); everything else
      // keeps the historical failure-string contract.
      if (isReleasedHandleError(error)) throw error;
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
  /**
   * PR-13 execution-Agent memory injection: the brief rides with the
   * user-level global conventions, the TARGET workspace's conventions
   * and cognition — all verbatim from disk. Strict isolation: the
   * delegating Bot's private layer and every other workspace's files
   * are never included (this method only reads `global/` and the
   * delegation's own workspace directory).
   */
  private delegationDispatchText(memory: Memory, delegation: DelegationRecord, brief: string): string {
    const sections: string[] = [];
    const globalConventions = memory.readGlobalConventions().trim();
    if (globalConventions.length > 0) {
      sections.push(`## 用户级约定（global/conventions.md 原文）\n${globalConventions}`);
    }
    const layer = memory.readWorkspaceLayer(delegation.workspace_id);
    const workspaceConventions = layer.conventions.trim();
    if (workspaceConventions.length > 0) {
      sections.push(`## 工作区约定（workspaces/${delegation.workspace_id}/conventions.md 原文）\n${workspaceConventions}`);
    }
    const workspaceCognition = layer.cognition.trim();
    if (workspaceCognition.length > 0) {
      sections.push(`## 工作区认知（workspaces/${delegation.workspace_id}/cognition.md）\n${workspaceCognition}`);
    }
    if (sections.length === 0) return brief;
    return [
      "以下是派活方注入的记忆原文（用户约定与工作区认知），请在执行时遵守；其后是本次任务书。",
      "",
      ...sections,
      "",
      "---",
      "",
      "任务书：",
      brief,
    ].join("\n");
  }

  /**
   * PR #20: delivery through the alive-host rotation — a released
   * failure (busy-check `answer()` or the notice `send()`) poisons
   * the host and retries the delivery on the next alive host. The
   * notice keeps `requestId = "result:" + exec_id`, so a retry can
   * never place a duplicate notice; `delivered` flips only after a
   * send succeeds, on whichever host that was.
   */
  private async deliverDelegationSummary(memory: Memory, delegation: DelegationRecord): Promise<string | null> {
    try {
      return await this.withAliveSessionHost(
        async () => this.deliverDelegationSummaryOnce(memory, delegation),
        {
          onReleased: (error) => {
            const diagnostic = new Error(
              `session host released (${errorMessage(error)}); poisoned and rotating to next alive host`,
            );
            this.reconcileReleasedDiagnostic = diagnostic;
            this.lastReconcileError = diagnostic;
          },
        },
      );
    } catch (error) {
      const message =
        error instanceof Error && error.message === "No session host configured"
          ? `No session control for bot session: ${delegation.bot_session}`
          : errorMessage(error);
      this.delegationErrors.set(delegation.exec_id, message);
      return message;
    }
  }

  private async deliverDelegationSummaryOnce(memory: Memory, delegation: DelegationRecord): Promise<string | null> {
    try {
      if (delegation.status === "cancelled" || delegation.delivered === 1) return null;
      this.ensureDelegationEpisode(memory, delegation);
      const control = this.resolveSessionHost()?.sessionControl?.(delegation.bot_session);
      if (!control) throw new Error(`No session control for bot session: ${delegation.bot_session}`);
      // PR #19 §4.1: defer while the Bot is busy. A `working` Bot may
      // already be reading this completion itself (`check_delegation`
      // by id / `memory_read` of the result event both account for it
      // server-side), so pushing a notice would duplicate what it is
      // about to see. Deferral leaves `delivered = 0` and records no
      // error; the next sweep retries. An `answer()` throw defers the
      // same way but records the error, exactly as a failed delivery.
      if (typeof control.answer === "function") {
        let answer: SessionControlAnswerResult;
        try {
          answer = await control.answer({ entries: 1 });
        } catch (error) {
          // Released: rethrow to the rotation wrapper (the whole
          // delivery retries on the next alive host).
          if (isReleasedHandleError(error)) throw error;
          const message = errorMessage(error);
          this.delegationErrors.set(delegation.exec_id, message);
          return message;
        }
        if (answer?.state === "working") return null;
      }
      // Re-read right before sending: the Bot may have observed the
      // completion (or the row may have been cancelled) while the
      // busy check was in flight. A tiny residual race window remains
      // between this re-read and `send()` — a marking landing exactly
      // there can still produce one notice, deduped host-side by the
      // `result:<exec_id>` request id.
      const fresh = memory.getDelegation(delegation.exec_id) ?? delegation;
      if (fresh.delivered === 1 || fresh.status === "cancelled") return null;
      await control.send({
        text: this.deliveryText(memory, fresh),
        author: workbenchSessionAuthor(),
        requestId: `result:${delegation.exec_id}`,
        whenBusy: "followUp",
      });
      memory.markDelegationDelivered(delegation.exec_id);
      this.delegationErrors.delete(delegation.exec_id);
      return null;
    } catch (error) {
      if (isReleasedHandleError(error)) throw error;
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
    // PR #19 §4.2: a concise plain-text notice only — never the raw
    // result body (no markdown headings/bold/fences can leak through).
    // The full result stays one `memory_read` away via the anchor.
    const label = stripProviderUuidPrefix(this.delegationModelLabel(memory, delegation));
    const modelPart = label !== null && label.length > 0 ? ` · model ${label}` : "";
    const resultPart =
      delegation.result_event != null ? ` Result [#e${delegation.result_event}] — read it with memory_read.` : "";
    const sessionRef = delegation.exec_session ?? "none";
    const name = delegation.name != null && delegation.name.trim().length > 0 ? delegation.name.trim() : null;
    const head =
      name !== null
        ? `Sub-agent "${name}" (${delegation.exec_id.slice(0, 13)}) ${delegation.role} ${delegation.status}`
        : `Sub-agent ${delegation.exec_id} ${delegation.role} ${delegation.status}`;
    return `${head}${modelPart} · workspace ${delegation.workspace_id}.${resultPart} Exec session: ${sessionRef}`;
  }

  private defaultDelegationModel(
    bot: BotRecord,
    workspace: { defaultDevModel: string | null; defaultReviewModel: string | null },
    role: DelegationRole,
  ): string | null {
    const main = usableProviderModelName(bot.mainModel);
    // PR #18 QA: `review` checks ONLY its own workspace default — it
    // never falls through to `defaultDevModel`; unset/unusable goes
    // straight to `bot.mainModel`. Only dev/research use the dev default.
    if (role === "review") {
      return usableProviderModelName(workspace.defaultReviewModel) ?? main;
    }
    return usableProviderModelName(workspace.defaultDevModel) ?? main;
  }

  /**
   * Async delegation model resolution (PR #18 §5), mirroring
   * `resolveOneShotModel`: explicit model → workspace role default
   * (research uses the dev default) → `bot.mainModel` → parent Bot
   * session's selected choice (raw object for `makeWorkspace`) →
   * `null` (callers fail `no_model` and create no session).
   */
  private async resolveDelegationModel(
    bot: BotRecord,
    workspace: { defaultDevModel: string | null; defaultReviewModel: string | null },
    role: DelegationRole,
    explicitModel: string | null,
  ): Promise<{ hostModel: string | SessionModelChoice; label: string } | null> {
    // Every string candidate must be a usable `provider/model` name;
    // bare strings are skipped down the chain (PR #18 QA).
    const explicit = usableProviderModelName(explicitModel);
    if (explicit !== null) return { hostModel: explicit, label: explicit };
    const fallback = usableProviderModelName(this.defaultDelegationModel(bot, workspace, role));
    if (fallback !== null) return { hostModel: fallback, label: fallback };
    // PR #20: a released-host failure here must NOT collapse into a
    // terminal `no_model` — it propagates (the dispatch wrapper
    // poisons/rotates, or the row stays `creating` for the next
    // sweep when no host remains). Non-released read failures keep
    // the historical "cannot tell" fallback to `null` below.
    const info = await this.sessionModelInfoFor(bot, {
      onReleased: (error) => {
        const diagnostic = new Error(
          `session host released (${errorMessage(error)}); poisoned and rotating to next alive host`,
        );
        this.reconcileReleasedDiagnostic = diagnostic;
        this.lastReconcileError = diagnostic;
      },
    }).catch((error: unknown) => {
      if (error instanceof SessionHostUnavailableError || isReleasedHandleError(error)) {
        throw error;
      }
      return undefined;
    });
    const choice = normalizeSessionModelChoice(info?.choice);
    if (choice !== null) {
      return { hostModel: choice, label: `${choice.provider}/${choice.model}` };
    }
    return null;
  }

  /** Stored resolved-model label from a brief event's meta (PR #18 §5). */
  private delegationModelLabel(memory: Memory, delegation: DelegationRecord): string | null {
    const briefEvent = memory.getEvent(delegation.brief_event);
    if (!briefEvent) return null;
    try {
      const meta = JSON.parse(briefEvent.meta_json) as { model?: unknown; modelChoice?: unknown };
      const choice = normalizeSessionModelChoice(meta.modelChoice);
      if (choice !== null) return `${choice.provider}/${choice.model}`;
      return usableProviderModelName(meta.model);
    } catch {
      return null;
    }
  }

  /**
   * The model resolved at dispatch (PR #18 §5): the brief event's
   * recorded choice object wins (exact crash recovery), else its
   * recorded label, else a fresh resolution for legacy rows whose
   * stored model was `null`.
   */
  private async resolvedModelForDelegation(
    memory: Memory,
    delegation: DelegationRecord,
    bot: BotRecord | undefined,
    workspace: { defaultDevModel: string | null; defaultReviewModel: string | null },
  ): Promise<string | SessionModelChoice | null> {
    const briefEvent = memory.getEvent(delegation.brief_event);
    if (briefEvent) {
      try {
        const meta = JSON.parse(briefEvent.meta_json) as { model?: unknown; modelChoice?: unknown };
        const choice = normalizeSessionModelChoice(meta.modelChoice);
        if (choice !== null) return choice;
        const stored = usableProviderModelName(meta.model);
        if (stored !== null) return stored;
        // meta.model null or a bare non-`provider/model` string is not
        // a usable stored model: fall through to a fresh resolution
        // below instead of dispatching a session that cannot run.
      } catch {
        // Fall through to a fresh resolution.
      }
    }
    if (!bot) return null;
    const resolved = await this.resolveDelegationModel(bot, workspace, delegation.role, null);
    return resolved?.hostModel ?? null;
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
      name: delegation.name ?? null,
      model: this.delegationModelLabel(memory, delegation),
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
      archivedAt: delegation.archived_at ?? null,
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
    let made: Awaited<ReturnType<SessionHost["makeWorkspace"]>>;
    try {
      made = await sessionHost.makeWorkspace({
        name: bot.name,
        model: bot.mainModel,
        location: workspace.dir,
        shared: false,
      });
    } catch (error) {
      // PR #20: a released failure poisons the host for every future
      // (background) caller; this manual creation itself fails.
      if (isReleasedHandleError(error)) this.poisonSessionHost(sessionHost);
      throw error;
    }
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
    try {
      await agent.setCompaction({ conversation, compaction: { enabled: false } });
    } catch (error) {
      if (sessionHost && isReleasedHandleError(error)) this.poisonSessionHost(sessionHost);
      throw error;
    }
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
    archiveDelegation: async (args) =>
      withHost(() => bridge.archiveDelegation(args.sessionId, (args.input ?? {}) as ArchiveDelegationInput)),
    updateBotProfile: async (args) =>
      withHost(() => bridge.updateBotProfile(args.sessionId, (args.input ?? {}) as BotProfileInput)),
    captureEvents: async (args) =>
      withHost(() => bridge.captureEvents(args.sessionId, (args.input ?? {}) as CaptureBotEventsInput)),
    reportContextUsage: async (args) =>
      withHost(() => bridge.reportContextUsage(args.sessionId, (args.input ?? {}) as ReportContextUsageInput)),
    checkToolProhibition: async (args) =>
      withHost(() => bridge.checkToolProhibition(args.sessionId, (args.input ?? {}) as ToolProhibitionInvocation)),
    recordPartStartEntry: async (args) =>
      withHost(() =>
        bridge.recordPartStartEntry?.(args.sessionId, (args.input ?? {}) as RecordPartStartEntryInput),
      ),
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
  requestBotRolloverForSession(sessionId: string, reason?: string): Promise<BotSessionRecord>;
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
  saveCognition(botId: string, content: string): Promise<SaveCognitionResult>;
  resolvePendingCheck(botId: string, input: ResolvePendingCheckInput): Promise<ResolvePendingCheckResult>;
  episodeTimeline(botId: string): Promise<EpisodeTimelineView>;
  episodeEvents(botId: string, episodeId: string): Promise<EpisodeEventsView>;
  reflectionStatus(botId: string): Promise<ReflectionStatusView>;
  requestReflection(botId: string): Promise<ReflectionStatusView>;
  createWorkspaceBot(input: CreateWorkspaceBotInput): Promise<WorkbenchBotView>;
  ensureBotSessionView(botId: string): Promise<WorkbenchBotView>;
  createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord>;
  createBot(input: CreateBotInput): Promise<WorkbenchBotView>;
  createWorkspaceAgentSession(input: CreateWorkspaceAgentSessionInput): Promise<WorkspaceSessionRecord>;
  listWorkspaceSessions(workspaceId: string, showBotSessions: boolean): Promise<WorkspaceSessionListItem[]>;
  archiveWorkspaceAgentSession(sessionRecordId: string): Promise<WorkspaceSessionRecord>;
  handOffAgentSessionToBot(input: HandOffAgentSessionInput): Promise<HandOffAgentSessionResult>;
  cancelDelegationForBot(botId: string, execId: string): Promise<DelegationResult>;
  archiveDelegationForBot(botId: string, execId: string): Promise<DelegationResult>;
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
    archiveDelegation: async (args) =>
      withHost(() => server.archiveDelegationForBot(args.botId as string, args.execId as string)),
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
    saveCognition: async (args) =>
      withHost(() => server.saveCognition(args.botId as string, args.content as string)),
    resolvePendingCheck: async (args) =>
      withHost(() =>
        server.resolvePendingCheck(args.botId as string, {
          checkId: args.checkId as string,
          action: args.action as "approve" | "dismiss",
          ...(typeof args.layer === "string" ? { layer: args.layer as ConventionLayer } : {}),
          ...(typeof args.text === "string" ? { text: args.text } : {}),
        }),
      ),
    episodeTimeline: async (args) => withHost(() => server.episodeTimeline(args.botId as string)),
    episodeEvents: async (args) =>
      withHost(() => server.episodeEvents(args.botId as string, args.episodeId as string)),
    reflectionStatus: async (args) => withHost(() => server.reflectionStatus(args.botId as string)),
    requestReflection: async (args) => withHost(() => server.requestReflection(args.botId as string)),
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
   * PR-12 memory-loop interval; defaults to
   * `DEFAULT_MEMORY_LOOP_INTERVAL_MS` (one minute). `0` disables
   * the idle segmentation/reflection sweep.
   */
  memoryLoopIntervalMs?: number;
  /**
   * PR-13 steward idle-sweep interval; defaults to
   * `DEFAULT_IDLE_SWEEP_INTERVAL_MS` (one minute). `0` disables the
   * timer (manual/test-driven sweeps only).
   */
  idleSweepIntervalMs?: number;
  /** PR-13 idle time past which the sweep rolls a Bot over (default 12h). */
  idleRolloverThresholdMs?: number;
  /**
   * Per-instance host builder (tests): given one Served instance's
   * `PartSelf`, return the session host bound to THAT instance's
   * handles. Production uses `sessionHostForPartSelf`; a host built
   * for one instance must never be reused for another (released
   * handles throw "pi.things.things: released"). The `ServerRuntime`
   * registry value does NOT signal that release on real Chord (it
   * keeps returning the current runtime) — the captured `Things`
   * reference state (`ref.state.value`) and released-handle errors
   * do; see `createDefaultServerFacet`.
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
    idleSweepIntervalMs:
      options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS,
    ...(options.idleRolloverThresholdMs !== undefined
      ? { idleRolloverThresholdMs: options.idleRolloverThresholdMs }
      : {}),
    ...(options.memoryLoopIntervalMs !== undefined
      ? { memoryLoopIntervalMs: options.memoryLoopIntervalMs }
      : {}),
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
 *
 * PR #20 release signalling: the `ServerRuntime` registry value
 * does NOT signal release on real Chord — `self.registry(
 * ServerRuntime)` keeps returning the last/current host-wide
 * runtime after a Served instance ends (verified on the real
 * peer). What signals release is the captured `Things` (and
 * `ThisDevice`) reference state (`ref.state.value` flipping to
 * `ended`/`failed`-released) and released-handle errors from calls
 * on those references. `SessionHost.isAlive()` therefore probes
 * the reference states, and background work additionally rotates
 * past a host whose first real call rejects with a released error
 * (poisoning it for good) — see `withAliveSessionHost`.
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
          idleSweepIntervalMs:
            options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS,
          ...(options.idleRolloverThresholdMs !== undefined
            ? { idleRolloverThresholdMs: options.idleRolloverThresholdMs }
            : {}),
          memoryLoopIntervalMs:
            options.memoryLoopIntervalMs ?? DEFAULT_MEMORY_LOOP_INTERVAL_MS,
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
