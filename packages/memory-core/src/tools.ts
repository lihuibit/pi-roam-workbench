import type { DatabaseSync } from "node:sqlite";
import {
  clampLimit,
  mapEpisode,
  mapEvent,
  type EpisodeRecord,
  type EventRecord,
  type ListEpisodesInput,
  type MemoryScope,
} from "./events.ts";
import { openReadOnlyDatabase } from "./schema.ts";

export interface MemoryToolContext {
  db: DatabaseSync;
  dbPath: string;
  botId?: string;
  workspaceId?: string;
}

export interface MemorySearchInput {
  query: string;
  scope?: MemoryScope;
  kind?: "event" | "episode";
  limit?: number;
}

export interface SearchHit {
  kind: "event" | "episode";
  id: number;
  eventId: number | null;
  snippet: string;
  scope: MemoryScope;
}

export interface MemoryReadInput {
  event_id?: number;
  session_id?: string;
  before?: number;
  after?: number;
}

export interface EventWindow {
  events: EventRecord[];
}

export interface MemoryQueryInput {
  sql: string;
}

export interface QueryResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  truncated: boolean;
}

export interface EpisodeCard {
  id: number;
  title: string;
  summary: string;
  start_event_id: number;
  end_event_id: number;
  kind: EpisodeRecord["kind"];
  ts: string;
}

const QUERY_ROW_LIMIT = 50;
const FORBIDDEN_SQL =
  /\b(insert|update|delete|drop|alter|create|attach|detach|vacuum|reindex|pragma|begin|commit|rollback|savepoint|release|grant|revoke|analyze)\b/i;
const REPLACE_INTO_SQL = /\breplace\s+into\b/i;

export function memoryEpisodes(ctx: MemoryToolContext, input: ListEpisodesInput = {}): EpisodeCard[] {
  // Caller filters can only narrow the context's visible scope, never widen it.
  if (input.botId && ctx.botId && input.botId !== ctx.botId) return [];
  if (input.workspaceId && ctx.workspaceId && input.workspaceId !== ctx.workspaceId) return [];

  const limit = clampLimit(input.limit, 20, 100);
  const vis = visibilityClause(ctx, input.scope);
  const clauses = [vis.sql];
  const params: string[] = [...vis.params];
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
  const rows = ctx.db
    .prepare(`SELECT * FROM episodes WHERE ${clauses.join(" AND ")} ORDER BY ts DESC, id DESC LIMIT ?`)
    .all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map(mapEpisode).map(toCard);
}

export function memorySearch(ctx: MemoryToolContext, input: MemorySearchInput): SearchHit[] {
  const query = input.query.trim();
  if (query.length === 0) return [];
  const limit = clampLimit(input.limit, 10, 50);
  const kind = input.kind;
  const hits: SearchHit[] = [];

  if (query.length < 3) {
    if (kind !== "event") hits.push(...searchEpisodesLike(ctx, query, input.scope, limit));
    if (kind !== "episode" && hits.length < limit) {
      hits.push(...searchEventsLike(ctx, query, input.scope, limit - hits.length));
    }
    return hits.slice(0, limit);
  }

  const phrase = ftsPhrase(query);
  if (kind !== "episode") hits.push(...searchEventsFts(ctx, phrase, input.scope, limit));
  if (kind !== "event" && hits.length < limit) {
    hits.push(...searchEpisodesFts(ctx, phrase, input.scope, limit - hits.length));
  }
  return hits.slice(0, limit);
}

export function memoryRead(ctx: MemoryToolContext, input: MemoryReadInput): EventWindow {
  const before = clampWindow(input.before, 5, 50);
  const after = clampWindow(input.after, 5, 50);
  // Visibility enforcement (PR-2 QA hardening): a caller may only ever read
  // events visible to its bound bot/workspace. Guessing a foreign event id
  // or widening the id window must not leak another bot's private events.
  const vis = visibilityClause(ctx, undefined);

  if (input.event_id != null) {
    const target = ctx.db
      .prepare(`SELECT * FROM events WHERE id = ? AND (${vis.sql})`)
      .get(input.event_id, ...vis.params) as Record<string, unknown> | undefined;
    if (!target) return { events: [] };
    const event = mapEvent(target);
    const rows = ctx.db
      .prepare(
        `SELECT * FROM events
         WHERE id BETWEEN ? AND ? AND (${vis.sql})
         ORDER BY id ASC`,
      )
      .all(event.id - before, event.id + after, ...vis.params) as Array<Record<string, unknown>>;
    return { events: rows.map(mapEvent) };
  }

  if (input.session_id) {
    const rows = ctx.db
      .prepare(
        `SELECT * FROM events
         WHERE session_id = ? AND (${vis.sql})
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(input.session_id, ...vis.params, before + after + 1) as Array<Record<string, unknown>>;
    return { events: rows.map(mapEvent).reverse() };
  }

  return { events: [] };
}

export function assertReadOnlySql(sql: string): string {
  const stripped = stripSqlNoise(sql).trim().replace(/;+\s*$/g, "");
  if (stripped.length === 0) throw new Error("SQL is empty");
  if (stripped.includes(";")) throw new Error("Only a single SQL statement is allowed");
  if (!/^(select|with)\b/i.test(stripped)) throw new Error("Only SELECT or WITH … SELECT is allowed");
  if (FORBIDDEN_SQL.test(stripped)) throw new Error("Write, DDL, transaction, ATTACH, and PRAGMA statements are rejected");
  if (REPLACE_INTO_SQL.test(stripped)) throw new Error("REPLACE INTO is rejected");
  if (/\binto\b/i.test(stripped) && !/\binsert\b/i.test(stripped)) {
    // SELECT … INTO is not valid read-only usage here.
    if (/\bselect\b[\s\S]*\binto\b/i.test(stripped)) {
      throw new Error("SELECT INTO is rejected");
    }
  }
  return neutralizeSql(sql).trim().replace(/;+\s*$/g, "");
}

export function memoryQuery(ctx: MemoryToolContext, input: MemoryQueryInput): QueryResult {
  const sql = assertReadOnlySql(input.sql);
  const bounded = `SELECT * FROM (${sql}\n) LIMIT ${QUERY_ROW_LIMIT + 1}`;
  const readDb = openReadOnlyDatabase(ctx.dbPath);
  try {
    const stmt = readDb.prepare(bounded);
    const rawRows = stmt.all() as Array<Record<string, unknown>>;
    const truncated = rawRows.length > QUERY_ROW_LIMIT;
    const rows = rawRows.slice(0, QUERY_ROW_LIMIT).map(normalizeRow);
    const columns = rows[0] ? Object.keys(rows[0]) : [];
    return { columns, rows, truncated };
  } finally {
    readDb.close();
  }
}

function clampWindow(value: number | undefined, fallback: number, max: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(value)));
}

function toCard(episode: EpisodeRecord): EpisodeCard {
  return {
    id: episode.id,
    title: episode.title,
    summary: episode.summary,
    start_event_id: episode.start_event_id,
    end_event_id: episode.end_event_id,
    kind: episode.kind,
    ts: episode.ts,
  };
}

function searchEventsFts(
  ctx: MemoryToolContext,
  phrase: string,
  scope: MemoryScope | undefined,
  limit: number,
): SearchHit[] {
  const vis = visibilityClause(ctx, scope, "e");
  const rows = ctx.db
    .prepare(
      `SELECT e.* FROM events_fts
       JOIN events e ON e.id = events_fts.rowid
       WHERE events_fts MATCH ? AND ${vis.sql}
       ORDER BY e.id DESC
       LIMIT ?`,
    )
    .all(phrase, ...vis.params, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const event = mapEvent(row);
    return {
      kind: "event" as const,
      id: event.id,
      eventId: event.id,
      snippet: event.content,
      scope: event.scope,
    };
  });
}

function searchEpisodesFts(
  ctx: MemoryToolContext,
  phrase: string,
  scope: MemoryScope | undefined,
  limit: number,
): SearchHit[] {
  const vis = visibilityClause(ctx, scope, "ep");
  const rows = ctx.db
    .prepare(
      `SELECT ep.* FROM episodes_fts
       JOIN episodes ep ON ep.id = episodes_fts.rowid
       WHERE episodes_fts MATCH ? AND ${vis.sql}
       ORDER BY ep.id DESC
       LIMIT ?`,
    )
    .all(phrase, ...vis.params, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const episode = mapEpisode(row);
    return {
      kind: "episode" as const,
      id: episode.id,
      eventId: episode.start_event_id,
      snippet: `${episode.title}: ${episode.summary}`,
      scope: episode.scope,
    };
  });
}

function searchEventsLike(
  ctx: MemoryToolContext,
  query: string,
  scope: MemoryScope | undefined,
  limit: number,
): SearchHit[] {
  const vis = visibilityClause(ctx, scope, "e");
  const rows = ctx.db
    .prepare(
      `SELECT e.* FROM events e
       WHERE e.content LIKE ? ESCAPE '\\' AND ${vis.sql}
       ORDER BY e.id DESC
       LIMIT ?`,
    )
    .all(likeContainsPattern(query), ...vis.params, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const event = mapEvent(row);
    return {
      kind: "event" as const,
      id: event.id,
      eventId: event.id,
      snippet: event.content,
      scope: event.scope,
    };
  });
}

function searchEpisodesLike(
  ctx: MemoryToolContext,
  query: string,
  scope: MemoryScope | undefined,
  limit: number,
): SearchHit[] {
  const vis = visibilityClause(ctx, scope, "ep");
  const pattern = likeContainsPattern(query);
  const rows = ctx.db
    .prepare(
      `SELECT ep.* FROM episodes ep
       WHERE (ep.title LIKE ? ESCAPE '\\' OR ep.summary LIKE ? ESCAPE '\\') AND ${vis.sql}
       ORDER BY ep.id DESC
       LIMIT ?`,
    )
    .all(pattern, pattern, ...vis.params, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const episode = mapEpisode(row);
    return {
      kind: "episode" as const,
      id: episode.id,
      eventId: episode.start_event_id,
      snippet: `${episode.title}: ${episode.summary}`,
      scope: episode.scope,
    };
  });
}

/**
 * Scope filter for every read tool. Caller filters can only narrow the
 * visible scope, never widen it:
 * - an explicit `workspace` scope with an unbound (undefined/empty)
 *   ctx.workspaceId matches nothing — never every workspace's rows;
 * - an explicit `bot` scope with an unbound ctx.botId matches nothing;
 * - with no explicit scope, the caller sees global rows plus its own
 *   bound workspace / bot rows (global only when neither is bound).
 */
export function visibilityClause(
  ctx: MemoryToolContext,
  scope: MemoryScope | undefined,
  alias?: string,
): { sql: string; params: Array<string> } {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  if (scope === "global") return { sql: `${col("scope")} = 'global'`, params: [] };
  if (scope === "workspace") {
    if (ctx.workspaceId) {
      return { sql: `${col("scope")} = 'workspace' AND ${col("workspace_id")} = ?`, params: [ctx.workspaceId] };
    }
    return { sql: "1 = 0", params: [] };
  }
  if (scope === "bot") {
    if (ctx.botId) {
      return { sql: `${col("scope")} = 'bot' AND ${col("bot_id")} = ?`, params: [ctx.botId] };
    }
    return { sql: "1 = 0", params: [] };
  }

  const parts = [`${col("scope")} = 'global'`];
  const params: string[] = [];
  if (ctx.workspaceId) {
    parts.push(`(${col("scope")} = 'workspace' AND ${col("workspace_id")} = ?)`);
    params.push(ctx.workspaceId);
  }
  if (ctx.botId) {
    parts.push(`(${col("scope")} = 'bot' AND ${col("bot_id")} = ?)`);
    params.push(ctx.botId);
  }
  return { sql: `(${parts.join(" OR ")})`, params };
}

function ftsPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

function likeContainsPattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function stripSqlNoise(sql: string): string {
  return scanSql(sql, false);
}

function neutralizeSql(sql: string): string {
  return scanSql(sql, true);
}

function scanSql(sql: string, preserveLiterals: boolean): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      out += " ";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
    } else if (ch === "'" || ch === '"' || ch === "`") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += preserveLiterals ? sql.slice(start, i) : `${ch}${ch}`;
    } else if (ch === "[") {
      const start = i;
      i += 1;
      while (i < sql.length && sql[i] !== "]") i += 1;
      i += 1;
      out += preserveLiterals ? sql.slice(start, i) : "[]";
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = typeof value === "bigint" ? Number(value) : value;
  }
  return out;
}
