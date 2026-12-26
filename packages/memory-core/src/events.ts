import type { DatabaseSync } from "node:sqlite";

export type MemoryScope = "global" | "workspace" | "bot";
export type EventActor = "user" | "bot" | "agent" | "system";
export type EpisodeKind = "chat_segment" | "agent_run";

export interface EventRecord {
  id: number;
  ts: string;
  scope: MemoryScope;
  workspace_id: string | null;
  bot_id: string | null;
  session_id: string | null;
  actor: EventActor;
  kind: string;
  content: string;
  meta_json: string;
}

export interface EpisodeRecord {
  id: number;
  scope: MemoryScope;
  workspace_id: string | null;
  bot_id: string | null;
  session_id: string | null;
  kind: EpisodeKind;
  title: string;
  summary: string;
  start_event_id: number;
  end_event_id: number;
  ts: string;
  /** Origin marker, e.g. 'reflection' for episodes written by idle reflection. */
  source: string | null;
}

export interface AppendEventInput {
  scope?: MemoryScope;
  workspaceId?: string | null;
  botId?: string | null;
  sessionId?: string | null;
  actor: EventActor;
  kind: string;
  content: string;
  meta?: Record<string, unknown>;
  ts?: string;
  /**
   * Idempotency key for captured events (PR-12): a second append with
   * the same key returns the existing row instead of duplicating it,
   * so streaming chunks, reconnects, restarts, and repeated hook
   * invocations never double-write one message/tool event. Also
   * honored when carried in `meta` as `dedupeKey` / `dedupe_key`.
   */
  dedupeKey?: string | null | undefined;
}

export interface CreateEpisodeInput {
  scope?: MemoryScope;
  workspaceId?: string | null;
  botId?: string | null;
  sessionId?: string | null;
  kind: EpisodeKind;
  title: string;
  summary: string;
  startEventId: number;
  endEventId: number;
  ts?: string;
  source?: string | null;
}

export interface ListEpisodesInput {
  scope?: MemoryScope;
  workspaceId?: string | null;
  botId?: string | null;
  since?: string;
  limit?: number;
}

const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._\-+=\/]+/gi;
const GITHUB_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const OPENAI_TOKEN_RE = /\bsk-(?:proj-|svcacct-|None-)?[A-Za-z0-9_\-]{20,}\b/g;
const SLACK_TOKEN_RE = /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g;
const AWS_ACCESS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const AWS_SECRET_ASSIGN_RE =
  /\b(?:aws_secret_access_key|aws_session_token)\s*[:=]\s*['"]?[A-Za-z0-9/+=]{16,}['"]?/gi;
const API_KEY_ASSIGN_RE =
  /\b(?:api[_-]?key|x-api-key|access[_-]?token|auth[_-]?token)\s*[:=]\s*['"]?[^\s'"]{8,}['"]?/gi;
const PASSWORD_ASSIGN_RE =
  /\b(?:password|passwd|pwd|secret|client_secret)\s*[:=]\s*['"]?[^\s'"]{4,}['"]?/gi;
const LONG_DIGITS_RE = /\b\d{16,}\b/g;

export function redactSecrets(text: string): string {
  return text
    .replace(PRIVATE_KEY_RE, "[REDACTED:private_key]")
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(GITHUB_TOKEN_RE, "[REDACTED:github_token]")
    .replace(OPENAI_TOKEN_RE, "[REDACTED:openai_token]")
    .replace(SLACK_TOKEN_RE, "[REDACTED:slack_token]")
    .replace(AWS_ACCESS_KEY_RE, "[REDACTED:aws_access_key]")
    .replace(AWS_SECRET_ASSIGN_RE, (match) => redactAssignment(match))
    .replace(API_KEY_ASSIGN_RE, (match) => redactAssignment(match))
    .replace(PASSWORD_ASSIGN_RE, (match) => redactAssignment(match))
    .replace(LONG_DIGITS_RE, "[REDACTED:digits]");
}

function redactAssignment(match: string): string {
  const idx = match.search(/[:=]/);
  if (idx < 0) return "[REDACTED]";
  return `${match.slice(0, idx + 1)} [REDACTED]`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : value == null ? null : String(value);
}

function asNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return Number(value);
}

export function mapEvent(row: Record<string, unknown>): EventRecord {
  return {
    id: asNumber(row.id),
    ts: String(row.ts),
    scope: row.scope as MemoryScope,
    workspace_id: asString(row.workspace_id),
    bot_id: asString(row.bot_id),
    session_id: asString(row.session_id),
    actor: row.actor as EventActor,
    kind: String(row.kind),
    content: String(row.content),
    meta_json: String(row.meta_json ?? "{}"),
  };
}

export function mapEpisode(row: Record<string, unknown>): EpisodeRecord {
  return {
    id: asNumber(row.id),
    scope: row.scope as MemoryScope,
    workspace_id: asString(row.workspace_id),
    bot_id: asString(row.bot_id),
    session_id: asString(row.session_id),
    kind: row.kind as EpisodeKind,
    title: String(row.title),
    summary: String(row.summary),
    start_event_id: asNumber(row.start_event_id),
    end_event_id: asNumber(row.end_event_id),
    ts: String(row.ts),
    source: asString(row.source),
  };
}

/**
 * Strip leading Pi Roam `<sender .../>` tags from human-facing text
 * (PR #14 §4.1): real user messages are captured verbatim with the
 * host's sender block, but segment titles, summary excerpts, and
 * handoff narratives must never surface the raw tag. Display-only —
 * the stored event `content` is never rewritten. Repeated tags and
 * surrounding whitespace are removed; a sender tag elsewhere in the
 * text (user-quoted) is left alone.
 */
export function stripSenderTags(text: string): string {
  let out = text;
  for (;;) {
    const trimmed = out.replace(/^\s+/, "");
    const match = /^<sender\b[^>]*\/?>/.exec(trimmed);
    if (!match) return trimmed === out ? out : trimmed;
    out = trimmed.slice(match[0].length);
  }
}

/** The idempotency key carried by an append input (explicit field wins over meta spellings). */
export function appendDedupeKey(input: AppendEventInput): string | null {
  const candidates: unknown[] = [input.dedupeKey, input.meta?.dedupeKey, input.meta?.dedupe_key];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate;
  }
  return null;
}

/** The already-captured row for a dedupe key, when one was ever written. */
export function findEventByDedupeKey(db: DatabaseSync, dedupeKey: string): EventRecord | undefined {
  if (typeof dedupeKey !== "string" || dedupeKey.length === 0) return undefined;
  const row = db.prepare("SELECT * FROM events WHERE dedupe_key = ?").get(dedupeKey) as
    | Record<string, unknown>
    | undefined;
  return row ? mapEvent(row) : undefined;
}

export function appendEvent(db: DatabaseSync, input: AppendEventInput): EventRecord {
  const scope = input.scope ?? (input.botId ? "bot" : input.workspaceId ? "workspace" : "global");
  const dedupeKey = appendDedupeKey(input);
  if (dedupeKey != null) {
    const existing = findEventByDedupeKey(db, dedupeKey);
    if (existing) return existing;
  }
  const content = redactSecrets(input.content);
  const metaJson = JSON.stringify(input.meta ?? {});
  const ts = input.ts ?? nowIso();
  const result = db
    .prepare(
      `INSERT INTO events (ts, scope, workspace_id, bot_id, session_id, actor, kind, content, meta_json, dedupe_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ts,
      scope,
      input.workspaceId ?? null,
      input.botId ?? null,
      input.sessionId ?? null,
      input.actor,
      input.kind,
      content,
      redactSecrets(metaJson),
      dedupeKey,
    );
  const id = Number(result.lastInsertRowid);
  const row = db.prepare("SELECT * FROM events WHERE id = ?").get(id) as Record<string, unknown>;
  return mapEvent(row);
}

export function getEvent(db: DatabaseSync, id: number): EventRecord | undefined {
  const row = db.prepare("SELECT * FROM events WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapEvent(row) : undefined;
}

export function eventExists(db: DatabaseSync, id: number): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM events WHERE id = ?").get(id);
  return row != null;
}

export function createEpisode(db: DatabaseSync, input: CreateEpisodeInput): EpisodeRecord {
  const scope = input.scope ?? (input.botId ? "bot" : input.workspaceId ? "workspace" : "global");
  const ts = input.ts ?? nowIso();
  const result = db
    .prepare(
      `INSERT INTO episodes (
         scope, workspace_id, bot_id, session_id, kind, title, summary,
         start_event_id, end_event_id, ts, source
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      scope,
      input.workspaceId ?? null,
      input.botId ?? null,
      input.sessionId ?? null,
      input.kind,
      redactSecrets(input.title),
      redactSecrets(input.summary),
      input.startEventId,
      input.endEventId,
      ts,
      input.source ?? null,
    );
  const id = Number(result.lastInsertRowid);
  const row = db.prepare("SELECT * FROM episodes WHERE id = ?").get(id) as Record<string, unknown>;
  return mapEpisode(row);
}

export function listEpisodes(db: DatabaseSync, input: ListEpisodesInput = {}): EpisodeRecord[] {
  const limit = clampLimit(input.limit, 20, 100);
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (input.scope) {
    clauses.push("scope = ?");
    params.push(input.scope);
  }
  if (input.workspaceId) {
    clauses.push("workspace_id = ?");
    params.push(input.workspaceId);
  }
  if (input.botId) {
    clauses.push("bot_id = ?");
    params.push(input.botId);
  }
  if (input.since) {
    clauses.push("ts >= ?");
    params.push(input.since);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM episodes ${where} ORDER BY ts DESC, id DESC LIMIT ?`)
    .all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map(mapEpisode);
}

/**
 * This Bot's newest user messages (`actor = 'user' AND kind = 'message'`),
 * newest first, skipping empty content (PR #18 §1). A dedicated query —
 * never a filter over a mixed recent-events window, which trailing
 * `tool_call`/`tool_result` rows would drown out.
 */
export function listRecentUserMessages(
  db: DatabaseSync,
  botId: string,
  limit = 5,
): EventRecord[] {
  const bounded = Math.max(1, Math.min(100, Math.floor(limit) || 5));
  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE scope = 'bot' AND bot_id = ? AND actor = 'user' AND kind = 'message'
         AND TRIM(content) <> ''
       ORDER BY id DESC LIMIT ?`,
    )
    .all(botId, bounded * 3 + 10) as Array<Record<string, unknown>>;
  return rows
    .map((row) => mapEvent(row))
    .filter((event) => stripSenderTags(event.content).trim().length > 0)
    .slice(0, bounded);
}

/**
 * This Bot's `bookmark` events in the part being closed — those after
 * the latest `rollover` event (all bookmarks when never rolled over) —
 * newest `limit` in chronological order (PR #18 §1).
 */
export function listBookmarksSinceLastRollover(
  db: DatabaseSync,
  botId: string,
  limit = 5,
): EventRecord[] {
  const bounded = Math.max(1, Math.min(100, Math.floor(limit) || 5));
  const rolloverRow = db
    .prepare(
      `SELECT MAX(id) AS max_id FROM events
       WHERE scope = 'bot' AND bot_id = ? AND kind = 'rollover'`,
    )
    .get(botId) as Record<string, unknown> | undefined;
  const rawMax = rolloverRow?.max_id;
  const sinceId =
    typeof rawMax === "bigint"
      ? Number(rawMax)
      : typeof rawMax === "number" && Number.isFinite(rawMax)
        ? rawMax
        : 0;
  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE scope = 'bot' AND bot_id = ? AND kind = 'bookmark' AND id > ?
       ORDER BY id DESC LIMIT ?`,
    )
    .all(botId, sinceId, bounded) as Array<Record<string, unknown>>;
  return rows.map((row) => mapEvent(row)).reverse();
}

export function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}
