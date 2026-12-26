import type { DatabaseSync } from "node:sqlite";
import {
  clampLimit,
  createEpisode,
  mapEpisode,
  mapEvent,
  redactSecrets,
  stripSenderTags,
  type EpisodeRecord,
  type EventRecord,
} from "./events.ts";

/**
 * Ordinary-chat segmentation (PR-12): turn captured Bot conversation
 * events (user messages, Bot replies, tool calls/results, bookmarks)
 * that no `chat_segment` episode covers yet into one
 * `kind = 'chat_segment'` episode per session, so idle reflection
 * has a digestible delta and the segment-start prompt's recent-title
 * list gains the new segment.
 *
 * Summary generation prefers the injected segment model caller; any
 * failure (no model configured, throw, empty output) falls back to a
 * deterministic structured summary — a segment is never dropped and
 * logging is never blocked. Segmentation never advances the
 * reflection watermark: the new episode is reflection's input.
 */

export const DEFAULT_CHAT_SEGMENT_IDLE_MS = 10 * 60 * 1000;
export const CHAT_SEGMENT_SOURCE = "chat-segment";

/** Event kinds that make up an ordinary chat segment. */
export const CHAT_SEGMENT_EVENT_KINDS = ["message", "tool_call", "tool_result", "bookmark"] as const;

export interface ChatSegmentModelInput {
  botId: string;
  workspaceId: string | null;
  sessionId: string | null;
  events: EventRecord[];
}

export interface ChatSegmentModelOutput {
  title: string;
  summary: string;
}

export type ChatSegmentModelResult = ChatSegmentModelOutput | string | null | undefined;

export type ChatSegmentModelCaller = (
  input: ChatSegmentModelInput,
) => Promise<ChatSegmentModelResult> | ChatSegmentModelResult;

export interface SegmentUnsegmentedOptions {
  botId: string;
  workspaceId?: string | null | undefined;
  sessionId?: string | null | undefined;
  /** Idle threshold in ms; events newer than this are left unsegmented unless `force`. */
  idleThresholdMs?: number | undefined;
  /** Segment regardless of idleness (manual reflection). */
  force?: boolean | undefined;
  /** Clock override (epoch ms) for tests and the server idle sweep. */
  nowMs?: number | undefined;
  modelCaller?: ChatSegmentModelCaller | undefined;
  maxEvents?: number | undefined;
}

export interface SegmentChatResult {
  episodes: EpisodeRecord[];
  eventsSegmented: number;
  /** Why the pass did (or did not) segment. */
  reason: string;
  skipped: boolean;
}

export interface EpisodeTimelineInput {
  botId?: string | undefined;
  workspaceId?: string | undefined;
  limit?: number | undefined;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function excerpt(text: string, max: number): string {
  const flat = collapse(stripSenderTags(text));
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export type ConversationLanguage = "zh" | "en";

function isCjkChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    (code >= 0x3400 && code <= 0x9dbf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3040 && code <= 0x30ff)
  );
}

function isLatinLetter(char: string): boolean {
  return (char >= "A" && char <= "Z") || (char >= "a" && char <= "z");
}

/** Whether texts carry any CJK or Latin letter signal at all. */
export function hasConversationLanguageSignal(texts: readonly string[]): boolean {
  for (const text of texts) {
    for (const char of text) {
      if (isCjkChar(char) || isLatinLetter(char)) return true;
    }
  }
  return false;
}

/**
 * Pure conversation-language detection (PR #18 §4): count CJK chars
 * vs Latin letters/words across `texts`; Chinese when CJK chars are
 * at least 20% of all letters or outnumber Latin words. No signal at
 * all falls back to `"zh"` (callers may pass current cognition as the
 * fallback text first when the delta itself is undecidable).
 */
export function detectConversationLanguage(texts: readonly string[]): ConversationLanguage {
  let cjk = 0;
  let latinLetters = 0;
  let latinWords = 0;
  for (const text of texts) {
    for (const char of text) {
      if (isCjkChar(char)) cjk += 1;
      else if (isLatinLetter(char)) latinLetters += 1;
    }
    latinWords += text.match(/[A-Za-z]+/g)?.length ?? 0;
  }
  const total = cjk + latinLetters;
  if (total === 0) return "zh";
  if (cjk > 0 && (cjk / total >= 0.2 || cjk > latinWords)) return "zh";
  return "en";
}

/** Detected language for one segment's events (user/bookmark texts first). */
function detectSegmentLanguage(
  events: readonly EventRecord[],
  language?: ConversationLanguage | undefined,
): ConversationLanguage {
  if (language !== undefined) return language;
  const primary = events
    .filter((event) => event.actor === "user" || event.kind === "bookmark")
    .map((event) => event.content);
  if (hasConversationLanguageSignal(primary)) return detectConversationLanguage(primary);
  return detectConversationLanguage(events.map((event) => event.content));
}

/** Deterministic fallback title from the segment's first user words. */
export function deterministicSegmentTitle(
  events: readonly EventRecord[],
  language?: ConversationLanguage | undefined,
): string {
  const lang = detectSegmentLanguage(events, language);
  const emptyTitle = lang === "zh" ? "对话片段" : "Chat segment";
  const firstUser = events.find((event) => event.actor === "user");
  const source = firstUser ?? events[0];
  if (!source) return emptyTitle;
  const text = excerpt(source.content, 48);
  return text.length > 0 ? text : emptyTitle;
}

/**
 * Deterministic structured fallback summary: shape (counts, first
 * user words, last Bot words, tools, bookmarks) without any model.
 * Secrets are redacted by `createEpisode` on write regardless.
 */
export function deterministicSegmentSummary(
  events: readonly EventRecord[],
  language?: ConversationLanguage | undefined,
): string {
  const lang = detectSegmentLanguage(events, language);
  if (events.length === 0) return lang === "zh" ? "空对话片段。" : "Empty chat segment.";
  const first = events[0]!;
  const last = events[events.length - 1]!;
  const counts = { user: 0, bot: 0, agent: 0, system: 0 };
  const kindCounts = new Map<string, number>();
  const tools = new Set<string>();
  const bookmarks: string[] = [];
  for (const event of events) {
    counts[event.actor] = (counts[event.actor] ?? 0) + 1;
    kindCounts.set(event.kind, (kindCounts.get(event.kind) ?? 0) + 1);
    if (event.kind === "tool_call" || event.kind === "tool_result") {
      try {
        const meta = JSON.parse(event.meta_json) as { toolName?: unknown };
        if (typeof meta.toolName === "string" && meta.toolName.length > 0) tools.add(meta.toolName);
      } catch {
        // Meta is advisory here; an unparseable blob adds no tool name.
      }
    }
    if (event.kind === "bookmark") bookmarks.push(excerpt(event.content, 120));
  }
  const kindText = [...kindCounts.entries()].map(([kind, n]) => `${n} ${kind}`).join(", ");
  const zh = lang === "zh";
  const lines = [
    zh
      ? `对话片段（events ${first.id}-${last.id}, ${events.length} events: ${kindText}）。`
      : `Chat segment (events ${first.id}-${last.id}, ${events.length} events: ${kindText}).`,
  ];
  const sep = zh ? "：" : ": ";
  const firstUser = events.find((event) => event.actor === "user");
  if (firstUser) lines.push(`${zh ? "用户首条" : "User first"}${sep}${excerpt(firstUser.content, 200)}`);
  const lastBot = [...events].reverse().find((event) => event.actor === "bot" && event.kind === "message");
  if (lastBot) lines.push(`${zh ? "Bot 末条" : "Bot last"}${sep}${excerpt(lastBot.content, 200)}`);
  if (tools.size > 0) lines.push(`${zh ? "工具" : "Tools"}${sep}${[...tools].sort().join(", ")}`);
  if (bookmarks.length > 0) lines.push(`${zh ? "书签" : "Bookmarks"}${sep}${bookmarks.join(" | ")}`);
  return lines.join("\n");
}

async function summarizeSegment(
  events: EventRecord[],
  options: SegmentUnsegmentedOptions,
  sessionId: string | null,
): Promise<{ title: string; summary: string }> {
  if (options.modelCaller) {
    try {
      const raw = await options.modelCaller({
        botId: options.botId,
        workspaceId: options.workspaceId ?? null,
        sessionId,
        events,
      });
      if (typeof raw === "string" && raw.trim().length > 0) {
        return {
          title: deterministicSegmentTitle(events),
          summary: redactSecrets(raw.trim()),
        };
      }
      if (raw != null && typeof raw === "object") {
        const title = typeof raw.title === "string" ? raw.title.trim() : "";
        const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
        if (title.length > 0 && summary.length > 0) return { title, summary };
      }
    } catch {
      // Fall through to the deterministic summary: never drop a segment.
    }
  }
  return {
    title: deterministicSegmentTitle(events),
    summary: deterministicSegmentSummary(events),
  };
}

/**
 * Segment every not-yet-covered chat event for one Bot (optionally
 * one session) into `chat_segment` episodes. Idempotent: covered
 * events (inside any existing chat_segment range for this Bot) are
 * never re-segmented, so re-running after a restart or a repeated
 * manual trigger creates nothing.
 */
export async function segmentUnsegmentedChat(
  db: DatabaseSync,
  options: SegmentUnsegmentedOptions,
): Promise<SegmentChatResult> {
  const botId = options.botId;
  if (typeof botId !== "string" || botId.trim().length === 0) {
    throw new TypeError("segmentUnsegmentedChat requires a non-empty botId");
  }
  const idleThresholdMs = options.idleThresholdMs ?? DEFAULT_CHAT_SEGMENT_IDLE_MS;
  if (!Number.isFinite(idleThresholdMs) || idleThresholdMs < 0) {
    throw new RangeError(`Invalid idleThresholdMs: ${options.idleThresholdMs}`);
  }
  const nowMs = options.nowMs ?? Date.now();
  const maxEvents =
    options.maxEvents != null && Number.isFinite(options.maxEvents) && options.maxEvents >= 1
      ? Math.floor(options.maxEvents)
      : 500;

  const kindPlaceholders = CHAT_SEGMENT_EVENT_KINDS.map(() => "?").join(", ");
  // Placeholder order in the SQL below: events.bot_id, kind IN (...),
  // then the episodes.bot_id inside NOT EXISTS.
  const params: Array<string | number> = [botId, ...CHAT_SEGMENT_EVENT_KINDS, botId];
  let sessionClause = "";
  if (options.sessionId != null) {
    sessionClause = " AND session_id = ?";
    params.push(options.sessionId);
  }
  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE scope = 'bot' AND bot_id = ?
         AND kind IN (${kindPlaceholders})
         AND NOT EXISTS (
           SELECT 1 FROM episodes e
           WHERE e.kind = 'chat_segment' AND e.scope = 'bot' AND e.bot_id = ?
             AND events.id BETWEEN e.start_event_id AND e.end_event_id
         )${sessionClause}
       ORDER BY id ASC LIMIT ?`,
    )
    .all(...params, maxEvents) as Array<Record<string, unknown>>;
  const events = rows.map(mapEvent);

  if (events.length === 0) {
    return { episodes: [], eventsSegmented: 0, reason: "No unsegmented chat events", skipped: true };
  }

  if (!options.force) {
    const last = events[events.length - 1]!;
    const lastMs = Date.parse(last.ts);
    if (Number.isFinite(lastMs) && nowMs - lastMs < idleThresholdMs) {
      return {
        episodes: [],
        eventsSegmented: 0,
        reason: `Bot session is not idle yet (last event ${Math.max(0, nowMs - lastMs)}ms ago, threshold ${idleThresholdMs}ms)`,
        skipped: true,
      };
    }
  }

  // One segment per session, oldest events first.
  const bySession = new Map<string, EventRecord[]>();
  for (const event of events) {
    const key = event.session_id ?? "";
    const group = bySession.get(key);
    if (group) group.push(event);
    else bySession.set(key, [event]);
  }

  const created: EpisodeRecord[] = [];
  for (const [sessionKey, group] of bySession) {
    const sessionId = sessionKey === "" ? null : sessionKey;
    const { title, summary } = await summarizeSegment(group, options, sessionId);
    const first = group[0]!;
    const last = group[group.length - 1]!;
    created.push(
      createEpisode(db, {
        scope: "bot",
        workspaceId: options.workspaceId ?? first.workspace_id,
        botId,
        sessionId,
        kind: "chat_segment",
        title,
        summary,
        startEventId: first.id,
        endEventId: last.id,
        ts: last.ts,
        source: CHAT_SEGMENT_SOURCE,
      }),
    );
  }
  return {
    episodes: created,
    eventsSegmented: events.length,
    reason: `Segmented ${events.length} chat events into ${created.length} episode(s)`,
    skipped: false,
  };
}

function visibilityClause(
  botId: string | undefined,
  workspaceId: string | undefined,
): { clause: string; params: string[] } {
  const parts = ["scope = 'global'"];
  const params: string[] = [];
  if (workspaceId) {
    parts.push("(scope = 'workspace' AND workspace_id = ?)");
    params.push(workspaceId);
  }
  if (botId) {
    parts.push("(scope = 'bot' AND bot_id = ?)");
    params.push(botId);
  }
  return { clause: `(${parts.join(" OR ")})`, params };
}

/** Reverse-chronological episode timeline visible to one Bot (newest first). */
export function listEpisodeTimeline(
  db: DatabaseSync,
  input: EpisodeTimelineInput = {},
): EpisodeRecord[] {
  const limit = clampLimit(input.limit, 50, 200);
  const { clause, params } = visibilityClause(input.botId, input.workspaceId);
  const rows = db
    .prepare(`SELECT * FROM episodes WHERE ${clause} ORDER BY ts DESC, id DESC LIMIT ?`)
    .all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map(mapEpisode);
}

/**
 * The raw events inside one episode's range (the timeline's expand
 * view), visibility-checked against the same Bot/workspace scope;
 * an invisible or unknown episode yields `undefined`, never a leak.
 */
export function episodeEvents(
  db: DatabaseSync,
  input: { botId?: string | undefined; workspaceId?: string | undefined; episodeId: number; limit?: number | undefined },
): EventRecord[] | undefined {
  const row = db.prepare("SELECT * FROM episodes WHERE id = ?").get(input.episodeId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return undefined;
  const episode = mapEpisode(row);
  const visible =
    episode.scope === "global" ||
    (episode.scope === "workspace" && input.workspaceId != null && episode.workspace_id === input.workspaceId) ||
    (episode.scope === "bot" && input.botId != null && episode.bot_id === input.botId);
  if (!visible) return undefined;
  const limit = clampLimit(input.limit, 200, 1000);
  const { clause, params } = visibilityClause(input.botId, input.workspaceId);
  const rows = db
    .prepare(
      `SELECT * FROM events WHERE id BETWEEN ? AND ? AND ${clause} ORDER BY id ASC LIMIT ?`,
    )
    .all(episode.start_event_id, episode.end_event_id, ...params, limit) as Array<
    Record<string, unknown>
  >;
  return rows.map(mapEvent);
}
