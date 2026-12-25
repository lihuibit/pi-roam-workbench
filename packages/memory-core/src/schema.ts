import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  id            INTEGER PRIMARY KEY,
  ts            TEXT    NOT NULL,
  scope         TEXT    NOT NULL CHECK (scope IN ('global', 'workspace', 'bot')),
  workspace_id  TEXT,
  bot_id        TEXT,
  session_id    TEXT,
  actor         TEXT    NOT NULL CHECK (actor IN ('user', 'bot', 'agent', 'system')),
  kind          TEXT    NOT NULL,
  content       TEXT    NOT NULL,
  meta_json     TEXT    NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS events_session ON events (session_id, id);
CREATE INDEX IF NOT EXISTS events_scope   ON events (scope, workspace_id, bot_id, id);

CREATE TABLE IF NOT EXISTS episodes (
  id              INTEGER PRIMARY KEY,
  scope           TEXT    NOT NULL CHECK (scope IN ('global', 'workspace', 'bot')),
  workspace_id    TEXT,
  bot_id          TEXT,
  session_id      TEXT,
  kind            TEXT    NOT NULL CHECK (kind IN ('chat_segment', 'agent_run')),
  title           TEXT    NOT NULL,
  summary         TEXT    NOT NULL,
  start_event_id  INTEGER NOT NULL REFERENCES events (id),
  end_event_id    INTEGER NOT NULL REFERENCES events (id),
  ts              TEXT    NOT NULL,
  source          TEXT
);
CREATE INDEX IF NOT EXISTS episodes_recent ON episodes (scope, workspace_id, bot_id, ts);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5 (
  content,
  content = 'events',
  content_rowid = 'id',
  tokenize = 'trigram'
);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5 (
  title,
  summary,
  content = 'episodes',
  content_rowid = 'id',
  tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts (rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON episodes BEGIN
  INSERT INTO episodes_fts (rowid, title, summary) VALUES (new.id, new.title, new.summary);
END;

CREATE TABLE IF NOT EXISTS reflection_state (
  bot_id           TEXT PRIMARY KEY,
  last_event_id    INTEGER NOT NULL DEFAULT 0,
  last_episode_id  INTEGER NOT NULL DEFAULT 0,
  updated_at       TEXT NOT NULL
);

-- Session Steward persistence (PR-2). CREATE TABLE IF NOT EXISTS makes this
-- an idempotent migration: opening a PR-1 database adds the tables without
-- touching events/episodes, and reopening a migrated database is a no-op.
CREATE TABLE IF NOT EXISTS bot_sessions (
  bot_id           TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL,
  part             INTEGER NOT NULL,
  epoch            INTEGER NOT NULL,
  state            TEXT NOT NULL CHECK (state IN ('normal', 'warned', 'deciding', 'compacting', 'rolling')),
  compactions      INTEGER NOT NULL DEFAULT 0,
  base_tokens      INTEGER NOT NULL DEFAULT 0,
  pending_rollover TEXT,
  updated_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS parts (
  bot_id     TEXT NOT NULL,
  part       INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  start_entry TEXT,
  end_entry   TEXT,
  reason      TEXT,
  handoff     TEXT,
  episode_id  INTEGER,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  PRIMARY KEY (bot_id, part)
);
`;

export function applyPragmas(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
}

/**
 * PR-2 QA: episodes.source marks rows written by idle reflection
 * ('reflection') so reflection can exclude its own output from future
 * deltas without advancing the episode watermark past unread episodes.
 * Existing PR-1 databases gain the column via ALTER; fresh ones already
 * have it from SCHEMA_SQL.
 */
function migrateEpisodesSourceColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(episodes)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "source")) {
    db.exec("ALTER TABLE episodes ADD COLUMN source TEXT");
  }
}

export function openDatabase(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  applyPragmas(db);
  db.exec(SCHEMA_SQL);
  migrateEpisodesSourceColumn(db);
  return db;
}

export function openReadOnlyDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA query_only = ON");
  return db;
}

// ---------------------------------------------------------------------------
// bot_sessions / parts persistence helpers (Session Steward, PR-2)
//
// One bot_sessions row per Bot tracks the current part + epoch. Every part
// gets a parts row when it starts; advancePart closes the old row (reason,
// handoff, episode anchor) and opens the next one atomically. All timestamps
// here are integer epoch milliseconds, matching the Session RFC schema.
// ---------------------------------------------------------------------------

export type BotSessionState = "normal" | "warned" | "deciding" | "compacting" | "rolling";

export interface BotSessionRecord {
  bot_id: string;
  session_id: string;
  part: number;
  epoch: number;
  state: BotSessionState;
  compactions: number;
  base_tokens: number;
  pending_rollover: string | null;
  updated_at: number;
}

export interface PartRecord {
  bot_id: string;
  part: number;
  session_id: string;
  start_entry: string | null;
  end_entry: string | null;
  reason: string | null;
  handoff: string | null;
  episode_id: number | null;
  started_at: number;
  ended_at: number | null;
}

export interface EnsureBotSessionInput {
  botId: string;
  sessionId: string;
  now?: number;
  startEntry?: string | null;
}

export interface AdvancePartInput {
  reason?: string | null;
  handoff?: string | null;
  episodeId?: number | null;
  endEntry?: string | null;
  startEntry?: string | null;
  sessionId?: string | null;
  now?: number;
}

export interface AdvancePartResult {
  session: BotSessionRecord;
  closedPart: PartRecord;
  newPart: PartRecord;
}

const BOT_SESSION_STATES: ReadonlySet<string> = new Set([
  "normal",
  "warned",
  "deciding",
  "compacting",
  "rolling",
]);

function resolveNow(now: number | undefined): number {
  if (now == null) return Date.now();
  if (!Number.isFinite(now) || now < 0) {
    throw new RangeError(`Invalid timestamp: ${now}`);
  }
  return Math.floor(now);
}

function requireNonEmpty(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function asNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return Number(value);
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumberOrNull(value: unknown): number | null {
  if (value == null) return null;
  return asNumber(value);
}

function mapBotSession(row: Record<string, unknown>): BotSessionRecord {
  return {
    bot_id: String(row.bot_id),
    session_id: String(row.session_id),
    part: asNumber(row.part),
    epoch: asNumber(row.epoch),
    state: row.state as BotSessionState,
    compactions: asNumber(row.compactions),
    base_tokens: asNumber(row.base_tokens),
    pending_rollover: asStringOrNull(row.pending_rollover),
    updated_at: asNumber(row.updated_at),
  };
}

function mapPart(row: Record<string, unknown>): PartRecord {
  return {
    bot_id: String(row.bot_id),
    session_id: String(row.session_id),
    part: asNumber(row.part),
    start_entry: asStringOrNull(row.start_entry),
    end_entry: asStringOrNull(row.end_entry),
    reason: asStringOrNull(row.reason),
    handoff: asStringOrNull(row.handoff),
    episode_id: asNumberOrNull(row.episode_id),
    started_at: asNumber(row.started_at),
    ended_at: asNumberOrNull(row.ended_at),
  };
}

function inTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // No active transaction to roll back; preserve the original error.
    }
    throw error;
  }
}

export function getBotSession(db: DatabaseSync, botId: string): BotSessionRecord | undefined {
  const row = db.prepare("SELECT * FROM bot_sessions WHERE bot_id = ?").get(botId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapBotSession(row) : undefined;
}

function requireBotSession(db: DatabaseSync, botId: string): BotSessionRecord {
  const session = getBotSession(db, botId);
  if (!session) throw new Error(`Unknown bot session for bot: ${botId}`);
  return session;
}

export function getPart(db: DatabaseSync, botId: string, part: number): PartRecord | undefined {
  const row = db
    .prepare("SELECT * FROM parts WHERE bot_id = ? AND part = ?")
    .get(botId, part) as Record<string, unknown> | undefined;
  return row ? mapPart(row) : undefined;
}

export function listParts(db: DatabaseSync, botId: string, limit = 100): PartRecord[] {
  const bounded = Math.max(1, Math.min(1000, Math.floor(limit) || 100));
  const rows = db
    .prepare("SELECT * FROM parts WHERE bot_id = ? ORDER BY part ASC LIMIT ?")
    .all(botId, bounded) as Array<Record<string, unknown>>;
  return rows.map(mapPart);
}

/**
 * Idempotently create the bot session at part 1 / epoch 1 (plus its parts
 * row). Re-calling with the same bot never resets part, epoch, or compaction
 * counters, so it is safe on every startup and after a rollover. A changed
 * sessionId is adopted without disturbing the counters.
 */
export function ensureBotSession(db: DatabaseSync, input: EnsureBotSessionInput): BotSessionRecord {
  const botId = requireNonEmpty(input.botId, "botId");
  const sessionId = requireNonEmpty(input.sessionId, "sessionId");
  const now = resolveNow(input.now);
  return inTransaction(db, () => {
    const existing = getBotSession(db, botId);
    if (existing) {
      if (existing.session_id !== sessionId) {
        db.prepare("UPDATE bot_sessions SET session_id = ?, updated_at = ? WHERE bot_id = ?").run(
          sessionId,
          now,
          botId,
        );
      }
      if (!getPart(db, botId, existing.part)) {
        db.prepare(
          `INSERT INTO parts (bot_id, part, session_id, start_entry, started_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(botId, existing.part, sessionId, input.startEntry ?? null, now);
      }
      return requireBotSession(db, botId);
    }
    db.prepare(
      `INSERT INTO bot_sessions
         (bot_id, session_id, part, epoch, state, compactions, base_tokens, pending_rollover, updated_at)
       VALUES (?, ?, 1, 1, 'normal', 0, 0, NULL, ?)`,
    ).run(botId, sessionId, now);
    db.prepare(
      `INSERT INTO parts (bot_id, part, session_id, start_entry, started_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(botId, 1, sessionId, input.startEntry ?? null, now);
    return requireBotSession(db, botId);
  });
}

export function setBotSessionState(
  db: DatabaseSync,
  botId: string,
  state: BotSessionState,
  now?: number,
): BotSessionRecord {
  requireBotSession(db, botId);
  if (!BOT_SESSION_STATES.has(state)) {
    throw new RangeError(`Invalid bot session state: ${state}`);
  }
  db.prepare("UPDATE bot_sessions SET state = ?, updated_at = ? WHERE bot_id = ?").run(
    state,
    resolveNow(now),
    botId,
  );
  return requireBotSession(db, botId);
}

export function setPendingRollover(
  db: DatabaseSync,
  botId: string,
  reason: string | null,
  now?: number,
): BotSessionRecord {
  requireBotSession(db, botId);
  db.prepare("UPDATE bot_sessions SET pending_rollover = ?, updated_at = ? WHERE bot_id = ?").run(
    reason,
    resolveNow(now),
    botId,
  );
  return requireBotSession(db, botId);
}

/** Record the context size after a steward action (the C/4 recheck gate base). */
export function updateBotSessionBaseTokens(
  db: DatabaseSync,
  botId: string,
  baseTokens: number,
  now?: number,
): BotSessionRecord {
  requireBotSession(db, botId);
  if (!Number.isFinite(baseTokens) || baseTokens < 0) {
    throw new RangeError(`Invalid baseTokens: ${baseTokens}`);
  }
  db.prepare("UPDATE bot_sessions SET base_tokens = ?, updated_at = ? WHERE bot_id = ?").run(
    Math.floor(baseTokens),
    resolveNow(now),
    botId,
  );
  return requireBotSession(db, botId);
}

/** epoch + 1. Compaction and rollover both start a new prefix-cache epoch. */
export function incrementBotSessionEpoch(
  db: DatabaseSync,
  botId: string,
  now?: number,
): BotSessionRecord {
  requireBotSession(db, botId);
  db.prepare(
    "UPDATE bot_sessions SET epoch = epoch + 1, updated_at = ? WHERE bot_id = ?",
  ).run(resolveNow(now), botId);
  return requireBotSession(db, botId);
}


/**
 * Record an in-place compaction: compactions + 1 and epoch + 1, back to
 * `normal`. Pass baseTokens (the post-compaction context size) when known so
 * the recheck gate can require C/4 growth before deciding again.
 */
export function recordCompaction(
  db: DatabaseSync,
  botId: string,
  input: { baseTokens?: number | null; now?: number } = {},
): BotSessionRecord {
  requireBotSession(db, botId);
  if (input.baseTokens != null && (!Number.isFinite(input.baseTokens) || input.baseTokens < 0)) {
    throw new RangeError(`Invalid baseTokens: ${input.baseTokens}`);
  }
  db.prepare(
    `UPDATE bot_sessions
     SET compactions = compactions + 1,
         epoch = epoch + 1,
         base_tokens = COALESCE(?, base_tokens),
         state = 'normal',
         updated_at = ?
     WHERE bot_id = ?`,
  ).run(
    input.baseTokens == null ? null : Math.floor(input.baseTokens),
    resolveNow(input.now),
    botId,
  );
  return requireBotSession(db, botId);
}

/**
 * Roll over to the next part in one transaction: close the current parts row
 * with the rollover reason / handoff / episode anchor, increment part and
 * epoch, reset per-part counters, clear any pending rollover, and open the
 * new parts row. The bot session row itself is never deleted.
 */
export function advancePart(db: DatabaseSync, botId: string, input: AdvancePartInput = {}): AdvancePartResult {
  requireNonEmpty(botId, "botId");
  const now = resolveNow(input.now);
  return inTransaction(db, () => {
    const current = requireBotSession(db, botId);
    const sessionId = input.sessionId ?? current.session_id;
    if (!getPart(db, botId, current.part)) {
      db.prepare(
        `INSERT INTO parts (bot_id, part, session_id, started_at) VALUES (?, ?, ?, ?)`,
      ).run(botId, current.part, sessionId, current.updated_at);
    }
    db.prepare(
      `UPDATE parts
       SET ended_at = ?,
           reason = COALESCE(?, reason),
           handoff = COALESCE(?, handoff),
           episode_id = COALESCE(?, episode_id),
           end_entry = COALESCE(?, end_entry)
       WHERE bot_id = ? AND part = ?`,
    ).run(now, input.reason ?? null, input.handoff ?? null, input.episodeId ?? null, input.endEntry ?? null, botId, current.part);
    const closedPart = getPart(db, botId, current.part);
    if (!closedPart) throw new Error(`Failed to close part ${current.part} for bot: ${botId}`);

    const nextPart = current.part + 1;
    db.prepare(
      `UPDATE bot_sessions
       SET session_id = ?, part = ?, epoch = epoch + 1, compactions = 0,
           base_tokens = 0, state = 'normal', pending_rollover = NULL, updated_at = ?
       WHERE bot_id = ?`,
    ).run(sessionId, nextPart, now, botId);
    db.prepare(
      `INSERT INTO parts (bot_id, part, session_id, start_entry, started_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(botId, nextPart, sessionId, input.startEntry ?? null, now);
    const newPart = getPart(db, botId, nextPart);
    if (!newPart) throw new Error(`Failed to open part ${nextPart} for bot: ${botId}`);
    return { session: requireBotSession(db, botId), closedPart, newPart };
  });
}
