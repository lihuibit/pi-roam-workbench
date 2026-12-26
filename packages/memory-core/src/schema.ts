import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  appendEvent,
  createEpisode,
  getEvent,
  mapEpisode,
  type EpisodeRecord,
  type EventRecord,
} from "./events.ts";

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
  meta_json     TEXT    NOT NULL DEFAULT '{}',
  dedupe_key    TEXT
);
-- PR-12 capture idempotency index is created by migratePr12Columns
-- (after the column is guaranteed to exist on pre-PR-12 databases).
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
  updated_at       TEXT NOT NULL,
  -- PR-12 reflection status surface (idle/running/succeeded/skipped/
  -- failed + reason + last run time); defaults keep legacy rows idle.
  status           TEXT NOT NULL DEFAULT 'idle',
  reason           TEXT NOT NULL DEFAULT '',
  last_run_at      TEXT NOT NULL DEFAULT ''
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
  pending_compaction TEXT,
  last_context_tokens INTEGER,
  last_context_window_tokens INTEGER,
  updated_at       INTEGER NOT NULL
);

-- PR-4 QA: one claimed steward operation per Bot at a time. 'pending'
-- is sweep-recorded intent no executor has adopted yet; 'claimed' is
-- owned by the executing worker under a lease (owner_token +
-- lease_expires_at); 'executed' means the worker already ran
-- reset()/compact() locally and only bookkeeping completion remains;
-- 'completed' is terminal, so duplicate completion calls by
-- operationId never re-advance part/epoch. An expired lease may be
-- taken over by a restarted worker (executed rows skip re-execution).
CREATE TABLE IF NOT EXISTS steward_operations (
  operation_id    TEXT PRIMARY KEY,
  bot_id          TEXT NOT NULL,
  action          TEXT NOT NULL CHECK (action IN ('compact', 'switch')),
  state           TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'executed', 'completed')),
  reason          TEXT,
  expected_epoch  INTEGER NOT NULL,
  expected_part   INTEGER NOT NULL,
  owner_token     TEXT,
  lease_expires_at INTEGER,
  executed_at     INTEGER,
  created_at      INTEGER NOT NULL,
  completed_at    INTEGER
);
CREATE INDEX IF NOT EXISTS steward_operations_bot ON steward_operations (bot_id, created_at);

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

-- Bot-to-agent delegations (PR-5). CREATE TABLE IF NOT EXISTS makes this
-- an idempotent migration: opening a pre-PR-5 database adds the table
-- (and indexes) without touching events/episodes, and reopening a
-- migrated database is a no-op. The plugin server is the sole writer.
CREATE TABLE IF NOT EXISTS delegations (
  exec_id         TEXT PRIMARY KEY,
  bot_id          TEXT NOT NULL,
  bot_session     TEXT NOT NULL,
  workspace_id    TEXT NOT NULL,
  exec_session    TEXT,
  role            TEXT NOT NULL CHECK (role IN ('dev', 'review', 'research')),
  status          TEXT NOT NULL CHECK (status IN ('creating', 'running', 'done', 'failed', 'stopped', 'cancelled')),
  brief_event     INTEGER NOT NULL,
  result_event    INTEGER,
  request_id      TEXT NOT NULL,
  delivered       INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
  dispatched_part INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  ended_at        INTEGER,
  -- PR #19: optional human-readable sub-agent name and archive stamp.
  -- Pre-PR-19 databases gain both via migrateDelegationPr19Columns.
  name            TEXT,
  archived_at     INTEGER
);
CREATE INDEX IF NOT EXISTS delegations_bot_created ON delegations (bot_id, created_at);
CREATE INDEX IF NOT EXISTS delegations_status_delivered ON delegations (status, delivered);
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

/** PR-4 QA: existing databases gain `bot_sessions.pending_compaction` via ALTER. */
function migrateBotSessionsColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(bot_sessions)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "pending_compaction")) {
    db.exec("ALTER TABLE bot_sessions ADD COLUMN pending_compaction TEXT");
  }
  // PR-13: worker-reported context occupancy (tokens + model window),
  // read back by the header snapshot. Additive on legacy databases.
  if (!columns.some((column) => column.name === "last_context_tokens")) {
    db.exec("ALTER TABLE bot_sessions ADD COLUMN last_context_tokens INTEGER");
  }
  if (!columns.some((column) => column.name === "last_context_window_tokens")) {
    db.exec("ALTER TABLE bot_sessions ADD COLUMN last_context_window_tokens INTEGER");
  }
}

/**
 * PR-4 QA round 2: existing steward_operations gain lease/executed columns
 * via ALTER. QA round 3: ALTER cannot widen the table-level CHECK written
 * by earlier schemas (`state IN ('pending','claimed','completed')`), so
 * when the stored CREATE lacks `'executed'` the table is rebuilt
 * transactionally (new table with the widened CHECK, rows copied over,
 * old dropped, index recreated) — preserving every existing row.
 */
function migrateStewardOperationColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(steward_operations)").all() as Array<{
    name: string;
  }>;
  for (const column of ["owner_token", "lease_expires_at", "executed_at"] as const) {
    if (!columns.some((candidate) => candidate.name === column)) {
      db.exec(`ALTER TABLE steward_operations ADD COLUMN ${column} ${column === "owner_token" ? "TEXT" : "INTEGER"}`);
    }
  }
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'steward_operations'")
    .get() as Record<string, unknown> | undefined;
  const sql = row && typeof row.sql === "string" ? row.sql : "";
  if (sql.length === 0 || sql.includes("'executed'")) return;
  inTransaction(db, () => {
    db.exec(`
CREATE TABLE steward_operations_new (
  operation_id    TEXT PRIMARY KEY,
  bot_id          TEXT NOT NULL,
  action          TEXT NOT NULL CHECK (action IN ('compact', 'switch')),
  state           TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'executed', 'completed')),
  reason          TEXT,
  expected_epoch  INTEGER NOT NULL,
  expected_part   INTEGER NOT NULL,
  owner_token     TEXT,
  lease_expires_at INTEGER,
  executed_at     INTEGER,
  created_at      INTEGER NOT NULL,
  completed_at    INTEGER
);
INSERT INTO steward_operations_new
  (operation_id, bot_id, action, state, reason, expected_epoch, expected_part, owner_token, lease_expires_at, executed_at, created_at, completed_at)
SELECT operation_id, bot_id, action, state, reason, expected_epoch, expected_part, owner_token, lease_expires_at, executed_at, created_at, completed_at
FROM steward_operations;
DROP TABLE steward_operations;
ALTER TABLE steward_operations_new RENAME TO steward_operations;
CREATE INDEX IF NOT EXISTS steward_operations_bot ON steward_operations (bot_id, created_at);
`);
  });
}

/**
 * PR-12 migrations for pre-PR-12 databases: `events.dedupe_key` (plus
 * its partial unique index) and the `reflection_state` status columns.
 * Fresh databases already have both from SCHEMA_SQL; existing rows
 * read back as keyless / idle, so this is a pure additive upgrade.
 */
function migratePr12Columns(db: DatabaseSync): void {
  const eventColumns = db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>;
  if (!eventColumns.some((column) => column.name === "dedupe_key")) {
    db.exec("ALTER TABLE events ADD COLUMN dedupe_key TEXT");
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS events_dedupe ON events (dedupe_key) WHERE dedupe_key IS NOT NULL",
  );
  const stateColumns = db.prepare("PRAGMA table_info(reflection_state)").all() as Array<{
    name: string;
  }>;
  const addStateColumn = (name: string, ddl: string): void => {
    if (!stateColumns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE reflection_state ADD COLUMN ${ddl}`);
    }
  };
  addStateColumn("status", "status TEXT NOT NULL DEFAULT 'idle'");
  addStateColumn("reason", "reason TEXT NOT NULL DEFAULT ''");
  addStateColumn("last_run_at", "last_run_at TEXT NOT NULL DEFAULT ''");
}

/**
 * PR #19 migrations for pre-PR-19 databases: `delegations.name` and
 * `delegations.archived_at`. Fresh databases already have both from
 * SCHEMA_SQL; existing rows read back NULL. Idempotent; never touches
 * events/episodes.
 */
function migrateDelegationPr19Columns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(delegations)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "name")) {
    db.exec("ALTER TABLE delegations ADD COLUMN name TEXT");
  }
  if (!columns.some((column) => column.name === "archived_at")) {
    db.exec("ALTER TABLE delegations ADD COLUMN archived_at INTEGER");
  }
}

export function openDatabase(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  applyPragmas(db);
  db.exec(SCHEMA_SQL);
  migrateEpisodesSourceColumn(db);
  migrateBotSessionsColumns(db);
  migrateStewardOperationColumns(db);
  migratePr12Columns(db);
  migrateDelegationPr19Columns(db);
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
  /** JSON `{operationId, reason}` for a sweep-recorded compaction awaiting execution, else null. */
  pending_compaction: string | null;
  /** Latest worker-reported context size in tokens (PR-13 occupancy), else null. */
  last_context_tokens?: number | null | undefined;
  /** Latest worker-reported model context window in tokens (PR-13), else null. */
  last_context_window_tokens?: number | null | undefined;
  updated_at: number;
}

export type StewardOperationAction = "compact" | "switch";
export type StewardOperationState = "pending" | "claimed" | "executed" | "completed";

/**
 * Default steward-operation lease: a restarted worker may take over after
 * this. Generous (5 min) so a long compaction is never stolen mid-flight;
 * the worker also renews while awaiting a compaction task.
 */
export const STEWARD_OPERATION_LEASE_MS = 300_000;

export interface StewardOperationRecord {
  operation_id: string;
  bot_id: string;
  action: StewardOperationAction;
  state: StewardOperationState;
  reason: string | null;
  expected_epoch: number;
  expected_part: number;
  /** Worker instance owning the lease; `null` until claimed. */
  owner_token: string | null;
  /** Epoch-ms lease expiry; `null` means unleased (pending intent). */
  lease_expires_at: number | null;
  /** When the worker locally executed reset()/compact(); set before completion bookkeeping. */
  executed_at: number | null;
  created_at: number;
  completed_at: number | null;
}

export interface ClaimStewardOperationInput {
  botId: string;
  action: StewardOperationAction;
  /** Resume token: re-claims this exact operation (retry after a failed completion). */
  operationId?: string | null;
  reason?: string | null;
  /** `pending` records sweep intent for a later executor; default `claimed`. */
  initialState?: "pending" | "claimed" | undefined;
  /** Lease owner (one token per worker instance). Absent resumes adopt the stored owner. */
  ownerToken?: string | null;
  /** Lease duration in ms from `now`; default `STEWARD_OPERATION_LEASE_MS`. */
  leaseMs?: number | null;
  now?: number;
}

export interface ClaimStewardOperationResult {
  operation: StewardOperationRecord;
  /** True when this caller owns execution of the returned operation. */
  granted: boolean;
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
  /** Post-reset context size recorded as the new part's `base_tokens`. */
  baseTokens?: number | null | undefined;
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
    pending_compaction: asStringOrNull(row.pending_compaction),
    last_context_tokens: asNumberOrNull(row.last_context_tokens),
    last_context_window_tokens: asNumberOrNull(row.last_context_window_tokens),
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
      } else if (input.startEntry != null && input.startEntry.length > 0) {
        // §4.5 backfill: a start entry learned after part creation
        // fills a still-empty anchor; first write still wins.
        db.prepare(
          `UPDATE parts SET start_entry = ? WHERE bot_id = ? AND part = ? AND start_entry IS NULL`,
        ).run(input.startEntry, botId, existing.part);
      }
      return requireBotSession(db, botId);
    }
    db.prepare(
      `INSERT INTO bot_sessions
         (bot_id, session_id, part, epoch, state, compactions, base_tokens, pending_rollover, pending_compaction, updated_at)
       VALUES (?, ?, 1, 1, 'normal', 0, 0, NULL, NULL, ?)`,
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

/**
 * Record the latest worker-reported context occupancy (PR-13): the
 * estimated current context size and, when known, the model window.
 * Either figure may be left unchanged by passing null/undefined.
 */
export function updateBotSessionContextUsage(
  db: DatabaseSync,
  botId: string,
  input: { contextTokens?: number | null | undefined; windowTokens?: number | null | undefined },
  now?: number,
): BotSessionRecord {
  requireBotSession(db, botId);
  for (const [label, value] of [
    ["contextTokens", input.contextTokens],
    ["windowTokens", input.windowTokens],
  ] as const) {
    if (value != null && (!Number.isFinite(value) || value < 0)) {
      throw new RangeError(`Invalid ${label}: ${value}`);
    }
  }
  db.prepare(
    `UPDATE bot_sessions
     SET last_context_tokens = COALESCE(?, last_context_tokens),
         last_context_window_tokens = COALESCE(?, last_context_window_tokens),
         updated_at = ?
     WHERE bot_id = ?`,
  ).run(
    input.contextTokens == null ? null : Math.floor(input.contextTokens),
    input.windowTokens == null ? null : Math.floor(input.windowTokens),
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
         last_context_tokens = COALESCE(?, last_context_tokens),
         pending_compaction = NULL,
         state = 'normal',
         updated_at = ?
     WHERE bot_id = ?`,
  ).run(
    input.baseTokens == null ? null : Math.floor(input.baseTokens),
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
 * new parts row. The bot session row itself is never deleted. The new
 * part's occupancy starts at its `baseTokens` (handoff estimate or the
 * worker's post-rollover measurement, PR #14 §4.2): the previous part's
 * `last_context_tokens` is reset in the same transaction so no surface
 * can keep showing the closed part's token count.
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
    const baseTokens = input.baseTokens ?? 0;
    if (!Number.isFinite(baseTokens) || baseTokens < 0) {
      throw new RangeError(`Invalid baseTokens: ${input.baseTokens}`);
    }
    db.prepare(
      `UPDATE bot_sessions
       SET session_id = ?, part = ?, epoch = epoch + 1, compactions = 0,
           base_tokens = ?, last_context_tokens = ?,
           state = 'normal', pending_rollover = NULL,
           pending_compaction = NULL, updated_at = ?
       WHERE bot_id = ?`,
    ).run(sessionId, nextPart, Math.floor(baseTokens), Math.floor(baseTokens), now, botId);
    db.prepare(
      `INSERT INTO parts (bot_id, part, session_id, start_entry, started_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(botId, nextPart, sessionId, input.startEntry ?? null, now);
    const newPart = getPart(db, botId, nextPart);
    if (!newPart) throw new Error(`Failed to open part ${nextPart} for bot: ${botId}`);
    return { session: requireBotSession(db, botId), closedPart, newPart };
  });
}

/**
 * Backfill a part's `start_entry` when it was not knowable at part
 * creation (PR #14 §4.5 — notably part 1, whose first durable entry
 * exists only once the session worker has run). First write wins: an
 * existing anchor is never overwritten, and a missing part row is
 * created for the CURRENT part only. Returns the (possibly unchanged)
 * part row, or `undefined` when no session/part exists yet.
 */
export function recordPartStartEntry(
  db: DatabaseSync,
  botId: string,
  startEntry: string,
  now?: number,
): PartRecord | undefined {
  requireNonEmpty(botId, "botId");
  if (typeof startEntry !== "string" || startEntry.trim().length === 0) {
    throw new TypeError("startEntry must be a non-empty string");
  }
  const session = getBotSession(db, botId);
  if (!session) return undefined;
  const existing = getPart(db, botId, session.part);
  if (!existing) {
    db.prepare(
      `INSERT INTO parts (bot_id, part, session_id, start_entry, started_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(botId, session.part, session.session_id, startEntry, resolveNow(now));
    return getPart(db, botId, session.part);
  }
  if (existing.start_entry === null) {
    db.prepare(
      `UPDATE parts SET start_entry = ? WHERE bot_id = ? AND part = ? AND start_entry IS NULL`,
    ).run(startEntry, botId, session.part);
  }
  return getPart(db, botId, session.part);
}

// ---------------------------------------------------------------------------
// Claimed steward operations (PR-4 QA): exactly one in-flight operation
// per Bot. `claimStewardOperation` creates or adopts the operation and
// reports whether this caller owns execution; completion is idempotent
// by operationId, so a duplicate `complete*` call can never re-advance
// part/epoch. The pending-intent columns mirror the in-flight operation
// for the action kind, so intent survives restarts.
// ---------------------------------------------------------------------------

export function setPendingCompaction(
  db: DatabaseSync,
  botId: string,
  value: { operationId: string; reason?: string | null } | null,
  now?: number,
): BotSessionRecord {
  requireBotSession(db, botId);
  db.prepare("UPDATE bot_sessions SET pending_compaction = ?, updated_at = ? WHERE bot_id = ?").run(
    value ? JSON.stringify({ operationId: value.operationId, reason: value.reason ?? null }) : null,
    resolveNow(now),
    botId,
  );
  return requireBotSession(db, botId);
}

function mapStewardOperation(row: Record<string, unknown>): StewardOperationRecord {
  return {
    operation_id: String(row.operation_id),
    bot_id: String(row.bot_id),
    action: row.action as StewardOperationAction,
    state: row.state as StewardOperationState,
    reason: asStringOrNull(row.reason),
    expected_epoch: asNumber(row.expected_epoch),
    expected_part: asNumber(row.expected_part),
    owner_token: asStringOrNull(row.owner_token),
    lease_expires_at: asNumberOrNull(row.lease_expires_at),
    executed_at: asNumberOrNull(row.executed_at),
    created_at: asNumber(row.created_at),
    completed_at: asNumberOrNull(row.completed_at),
  };
}

function leaseExpiry(input: ClaimStewardOperationInput, now: number): number {
  const leaseMs = input.leaseMs ?? STEWARD_OPERATION_LEASE_MS;
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new RangeError(`Invalid steward operation leaseMs: ${input.leaseMs}`);
  }
  return now + Math.floor(leaseMs);
}

function leaseExpired(operation: StewardOperationRecord, now: number): boolean {
  // Legacy rows written before leases existed have lease_expires_at NULL:
  // a claimed/executed row with no lease is always take-overable, never a
  // permanent deadlock.
  return operation.lease_expires_at == null || operation.lease_expires_at <= now;
}

/**
 * Release an EXPIRED lease back to a claimable state (QA Round 3
 * P1 #2): a dead worker's `claimed` row returns to
 * `pending / owner NULL / lease NULL` so any live worker can claim
 * it immediately; an `executed` row keeps its executed marker (the
 * local reset/compact already happened — never re-execute) but
 * drops owner+lease so bookkeeping takeover is never deadlocked.
 */
function releaseExpiredLease(
  db: DatabaseSync,
  operation: StewardOperationRecord,
  now: number,
): StewardOperationRecord {
  if (!leaseExpired(operation, now)) return operation;
  if (operation.state === "claimed") {
    db.prepare(
      `UPDATE steward_operations
       SET state = 'pending', owner_token = NULL, lease_expires_at = NULL
       WHERE operation_id = ? AND state = 'claimed'`,
    ).run(operation.operation_id);
  } else if (operation.state === "executed") {
    db.prepare(
      `UPDATE steward_operations
       SET owner_token = NULL, lease_expires_at = NULL
       WHERE operation_id = ? AND state = 'executed'`,
    ).run(operation.operation_id);
  } else {
    return operation;
  }
  return requireStewardOperation(db, operation.operation_id);
}

/**
 * Take (or renew) the lease on an in-flight operation in an implicit
 * transaction step. An OWNERLESS touch (sweep/recovery without a
 * worker token) never renews a lease: on an expired row it releases
 * the dead lease instead (see `releaseExpiredLease`) — renewing via
 * `COALESCE(NULL, owner_token)` previously kept a dead worker's
 * token and pushed expiry +5min forever, deadlocking takeover.
 * A named owner always replaces `owner_token` and refreshes expiry.
 */
function acquireLease(
  db: DatabaseSync,
  operation: StewardOperationRecord,
  ownerToken: string | null,
  leaseExpiresAt: number,
  now: number,
  nextState?: StewardOperationState,
): StewardOperationRecord {
  if (ownerToken === null) {
    if ((operation.state === "claimed" || operation.state === "executed") && leaseExpired(operation, now)) {
      return releaseExpiredLease(db, operation, now);
    }
    return operation;
  }
  db.prepare(
    `UPDATE steward_operations
     SET owner_token = ?, lease_expires_at = ?, state = ?
     WHERE operation_id = ?`,
  ).run(ownerToken, leaseExpiresAt, nextState ?? operation.state, operation.operation_id);
  return requireStewardOperation(db, operation.operation_id);
}

export function getStewardOperation(
  db: DatabaseSync,
  operationId: string,
): StewardOperationRecord | undefined {
  const row = db.prepare("SELECT * FROM steward_operations WHERE operation_id = ?").get(operationId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapStewardOperation(row) : undefined;
}

function requireStewardOperation(db: DatabaseSync, operationId: string): StewardOperationRecord {
  const operation = getStewardOperation(db, operationId);
  if (!operation) throw new Error(`Unknown steward operation: ${operationId}`);
  return operation;
}

/**
 * Claim (or adopt/resume) the Bot's single in-flight steward operation.
 * A fresh claim is `claimed` (or `pending` when `initialState` says so,
 * for sweep-recorded intent). A concurrent fresh claim while one is
 * `claimed` returns it with `granted: false`. Passing `operationId`
 * resumes that exact operation — the retry path after local execution
 * succeeded but completion bookkeeping failed.
 *
 * Leases: a `claimed`/`executed` row is owned by `ownerToken` until
 * `lease_expires_at`. Resuming with the same owner (or no stored owner)
 * renews; a different owner is refused while the lease is live and
 * takes over once it expires — the restarted-worker path. Taking over
 * an `executed` row returns it still `executed`, so the new owner
 * skips `reset()`/`compact()` and only completes the bookkeeping.
 * A fresh claim likewise adopts an expired in-flight row (same action)
 * instead of deadlocking on it forever.
 */
export function claimStewardOperation(
  db: DatabaseSync,
  input: ClaimStewardOperationInput,
): ClaimStewardOperationResult {
  const botId = requireNonEmpty(input.botId, "botId");
  if (input.action !== "compact" && input.action !== "switch") {
    throw new RangeError(`Invalid steward operation action: ${input.action}`);
  }
  const now = resolveNow(input.now);
  const expires = leaseExpiry(input, now);
  const ownerToken = input.ownerToken ?? null;
  return inTransaction(db, () => {
    const session = requireBotSession(db, botId);
    if (input.operationId) {
      const existing = requireStewardOperation(db, input.operationId);
      if (existing.bot_id !== botId) {
        throw new Error(`Steward operation ${input.operationId} belongs to bot ${existing.bot_id}, not ${botId}`);
      }
      if (existing.state === "completed") return { operation: existing, granted: false };
      if (existing.state === "pending") {
        // Only a named worker takes ownership; an ownerless touch
        // (sweep/recovery) leaves the intent pending for a worker.
        if (ownerToken === null) return { operation: existing, granted: false };
        return {
          operation: acquireLease(db, existing, ownerToken, expires, now, "claimed"),
          granted: true,
        };
      }
      if (ownerToken === null) {
        // Ownerless touch NEVER renews (QA Round 3 P1 #2): an expired
        // lease is released cleanly instead of being extended forever
        // under the dead worker's token.
        return { operation: releaseExpiredLease(db, existing, now), granted: false };
      }
      const ownedByCaller = existing.owner_token === null || existing.owner_token === ownerToken;
      if (!ownedByCaller && !leaseExpired(existing, now)) {
        return { operation: existing, granted: false };
      }
      // Same-owner resume/renew, or takeover of an expired lease
      // (acquireLease replaces owner_token with the new worker's).
      return { operation: acquireLease(db, existing, ownerToken, expires, now), granted: true };
    }
    const inFlight = db
      .prepare(
        `SELECT * FROM steward_operations
         WHERE bot_id = ? AND state IN ('pending', 'claimed', 'executed')
         ORDER BY created_at ASC, operation_id ASC LIMIT 1`,
      )
      .get(botId) as Record<string, unknown> | undefined;
    if (inFlight) {
      const operation = mapStewardOperation(inFlight);
      if (operation.state === "pending") {
        const adoptable =
          operation.action === input.action && input.initialState !== "pending" && ownerToken !== null;
        if (!adoptable) return { operation, granted: false };
        return {
          operation: acquireLease(db, operation, ownerToken, expires, now, "claimed"),
          granted: true,
        };
      }
      // claimed/executed with an expired lease: an ownerless touch
      // (sweep/recovery) releases the dead lease cleanly instead of
      // renewing it under the dead token (QA Round 3 P1 #2).
      if (leaseExpired(operation, now) && ownerToken === null) {
        return { operation: releaseExpiredLease(db, operation, now), granted: false };
      }
      // claimed/executed: takeover only after lease expiry, same action.
      if (operation.action === input.action && leaseExpired(operation, now)) {
        return { operation: acquireLease(db, operation, ownerToken, expires, now), granted: true };
      }
      return { operation, granted: false };
    }
    const operationId = randomUUID();
    const state: StewardOperationState = input.initialState ?? "claimed";
    const reason = input.reason ?? null;
    const leased = state === "claimed";
    db.prepare(
      `INSERT INTO steward_operations
         (operation_id, bot_id, action, state, reason, expected_epoch, expected_part, owner_token, lease_expires_at, executed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      operationId,
      botId,
      input.action,
      state,
      reason,
      session.epoch,
      session.part,
      leased ? ownerToken : null,
      leased ? expires : null,
      now,
    );
    if (input.action === "compact") {
      db.prepare("UPDATE bot_sessions SET pending_compaction = ?, updated_at = ? WHERE bot_id = ?").run(
        JSON.stringify({ operationId, reason }),
        now,
        botId,
      );
    } else if (reason !== null) {
      db.prepare("UPDATE bot_sessions SET pending_rollover = ?, updated_at = ? WHERE bot_id = ?").run(
        reason,
        now,
        botId,
      );
    }
    return { operation: requireStewardOperation(db, operationId), granted: leased };
  });
}

/**
 * Persist that the owning worker has locally executed `reset()` /
 * `compact()` for this operation. Called immediately after execution,
 * before completion bookkeeping, so a worker restart resumes by only
 * completing — never re-executing. Idempotent.
 */
export function markStewardOperationExecuted(
  db: DatabaseSync,
  operationId: string,
  now?: number,
): StewardOperationRecord {
  const existing = requireStewardOperation(db, operationId);
  if (existing.state === "completed" || existing.state === "executed") return existing;
  const at = resolveNow(now);
  db.prepare(
    "UPDATE steward_operations SET state = 'executed', executed_at = COALESCE(executed_at, ?) WHERE operation_id = ?",
  ).run(at, operationId);
  return requireStewardOperation(db, operationId);
}

/**
 * Release an in-flight operation whose local execution failed (e.g. a
 * compaction task settled non-completed): the row is deleted and its
 * pending-compaction intent cleared, so a later retry starts fresh.
 * Completed operations are untouched; returns whether a row was released.
 */
export function releaseStewardOperation(
  db: DatabaseSync,
  operationId: string,
  now?: number,
): boolean {
  const existing = getStewardOperation(db, operationId);
  if (!existing || existing.state === "completed") return false;
  const at = resolveNow(now);
  return inTransaction(db, () => {
    db.prepare("DELETE FROM steward_operations WHERE operation_id = ?").run(operationId);
    const pending = db
      .prepare("SELECT pending_compaction FROM bot_sessions WHERE bot_id = ?")
      .get(existing.bot_id) as Record<string, unknown> | undefined;
    const raw = pending ? asStringOrNull(pending.pending_compaction) : null;
    if (raw !== null) {
      let ownsPending = false;
      try {
        ownsPending = (JSON.parse(raw) as { operationId?: unknown }).operationId === operationId;
      } catch {
        ownsPending = false;
      }
      if (ownsPending) {
        db.prepare("UPDATE bot_sessions SET pending_compaction = NULL, updated_at = ? WHERE bot_id = ?").run(
          at,
          existing.bot_id,
        );
      }
    }
    return true;
  });
}

/** Mark an operation completed; already-completed operations return as-is (idempotent). */
export function completeStewardOperation(
  db: DatabaseSync,
  operationId: string,
  now?: number,
): StewardOperationRecord {
  const existing = requireStewardOperation(db, operationId);
  if (existing.state === "completed") return existing;
  db.prepare(
    "UPDATE steward_operations SET state = 'completed', completed_at = ? WHERE operation_id = ?",
  ).run(resolveNow(now), operationId);
  return requireStewardOperation(db, operationId);
}

// ---------------------------------------------------------------------------
// Delegations (PR-5): one row per Bot -> execution-agent dispatch. The row
// is persisted (status `creating`) BEFORE any host side effect, so a crash
// at any point after creation is recoverable by reconciliation: `creating`
// rows resume creation/dispatch with the same idempotency key
// (`request_id = exec_id`), `running` rows reconcile against the execution
// session, and terminal rows with `delivered = 0` re-deliver their concise
// summary exactly once (`request_id = "result:" + exec_id`).
//
// `delivered = 1` means the completion is accounted for — pushed to the
// owning Bot or already observed by it (PR #19 notice dedup); cancelled
// rows are never delivered or marked.
//
// Transition law, enforced here in SQL guards (never by caller convention):
// - `cancelled` is a lock: once cancelled, NO transition overwrites it to
//   `done`/`failed`/`stopped` (or anything else), and cancelled rows are
//   never delivered.
// - Terminal `done`/`failed`/`stopped` rows never transition again; only
//   the idempotent `delivered` 0 -> 1 flip remains for them.
// - `delivered` 0 -> 1 is strictly idempotent.
// ---------------------------------------------------------------------------

export type DelegationRole = "dev" | "review" | "research";
export type DelegationStatus =
  | "creating"
  | "running"
  | "done"
  | "failed"
  | "stopped"
  | "cancelled";

export type DelegationTerminalStatus = "done" | "failed" | "stopped";

export interface DelegationRecord {
  exec_id: string;
  bot_id: string;
  bot_session: string;
  workspace_id: string;
  exec_session: string | null;
  role: DelegationRole;
  status: DelegationStatus;
  brief_event: number;
  result_event: number | null;
  request_id: string;
  delivered: number;
  dispatched_part: number;
  created_at: number;
  ended_at: number | null;
  /** PR #19: optional human-readable sub-agent name, else null. */
  name: string | null;
  /** PR #19: epoch-ms when a terminal delegation was archived, else null. */
  archived_at: number | null;
}

export interface CreateDelegationInput {
  execId?: string | undefined;
  botId: string;
  botSession: string;
  workspaceId: string;
  role: DelegationRole;
  briefEvent: number;
  dispatchedPart: number;
  /** PR #19: optional human-readable sub-agent name. */
  name?: string | null;
  now?: number;
}

export interface ListDelegationsInput {
  botId?: string | undefined;
  workspaceId?: string | undefined;
  status?: DelegationStatus | undefined;
  limit?: number | undefined;
  /** PR #19: true = only archived rows, false = only unarchived, omitted = both. */
  archived?: boolean | undefined;
}

export interface TransitionDelegationInput {
  to: DelegationStatus;
  resultEvent?: number | null | undefined;
  endedAt?: number | null | undefined;
  now?: number;
}

export interface FinishDelegationInput {
  status: DelegationTerminalStatus;
  /** Full result text stored in the `agent_result` event (secret-redacted on write). */
  content: string;
  /** Episode title; defaults from the terminal status. */
  title?: string | undefined;
  /** Concise episode summary; defaults to a truncated `content`. */
  summary?: string | undefined;
  now?: number;
}

export interface FinishDelegationResult {
  delegation: DelegationRecord;
  event: EventRecord | undefined;
  episode: EpisodeRecord | undefined;
  /** True only when THIS call performed the terminal transition. */
  applied: boolean;
}

const DELEGATION_ROLES: ReadonlySet<string> = new Set(["dev", "review", "research"]);
const DELEGATION_STATUSES: ReadonlySet<string> = new Set([
  "creating",
  "running",
  "done",
  "failed",
  "stopped",
  "cancelled",
]);

/** Valid forward transitions. `cancelled` and terminal rows have none: they are locks. */
const DELEGATION_TRANSITIONS: Readonly<Record<DelegationStatus, readonly DelegationStatus[]>> = {
  creating: ["running", "done", "failed", "stopped", "cancelled"],
  running: ["done", "failed", "stopped", "cancelled"],
  done: [],
  failed: [],
  stopped: [],
  cancelled: [],
};

function mapDelegation(row: Record<string, unknown>): DelegationRecord {
  return {
    exec_id: String(row.exec_id),
    bot_id: String(row.bot_id),
    bot_session: String(row.bot_session),
    workspace_id: String(row.workspace_id),
    exec_session: asStringOrNull(row.exec_session),
    role: row.role as DelegationRole,
    status: row.status as DelegationStatus,
    brief_event: asNumber(row.brief_event),
    result_event: asNumberOrNull(row.result_event),
    request_id: String(row.request_id),
    delivered: asNumber(row.delivered),
    dispatched_part: asNumber(row.dispatched_part),
    created_at: asNumber(row.created_at),
    ended_at: asNumberOrNull(row.ended_at),
    name: asStringOrNull(row.name),
    archived_at: asNumberOrNull(row.archived_at),
  };
}

export function getDelegation(db: DatabaseSync, execId: string): DelegationRecord | undefined {
  const row = db.prepare("SELECT * FROM delegations WHERE exec_id = ?").get(execId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapDelegation(row) : undefined;
}

function requireDelegation(db: DatabaseSync, execId: string): DelegationRecord {
  const delegation = getDelegation(db, execId);
  if (!delegation) throw new Error(`Unknown delegation: ${execId}`);
  return delegation;
}

/**
 * Persist a new delegation in `creating` (delivered = 0, request_id =
 * exec_id) BEFORE any host side effect. `execId` is generated when absent.
 */
export function createDelegation(db: DatabaseSync, input: CreateDelegationInput): DelegationRecord {
  const botId = requireNonEmpty(input.botId, "botId");
  const botSession = requireNonEmpty(input.botSession, "botSession");
  const workspaceId = requireNonEmpty(input.workspaceId, "workspaceId");
  if (!DELEGATION_ROLES.has(input.role)) {
    throw new RangeError(`Invalid delegation role: ${input.role}`);
  }
  if (!Number.isInteger(input.briefEvent) || input.briefEvent <= 0) {
    throw new RangeError(`Invalid briefEvent: ${input.briefEvent}`);
  }
  if (!Number.isInteger(input.dispatchedPart) || input.dispatchedPart < 1) {
    throw new RangeError(`Invalid dispatchedPart: ${input.dispatchedPart}`);
  }
  const execId =
    input.execId != null && String(input.execId).trim().length > 0
      ? String(input.execId).trim()
      : `exec-${randomUUID()}`;
  const now = resolveNow(input.now);
  db.prepare(
    `INSERT INTO delegations
       (exec_id, bot_id, bot_session, workspace_id, exec_session, role, status,
        brief_event, result_event, request_id, delivered, dispatched_part, created_at, ended_at, name, archived_at)
     VALUES (?, ?, ?, ?, NULL, ?, 'creating', ?, NULL, ?, 0, ?, ?, NULL, ?, NULL)`,
  ).run(execId, botId, botSession, workspaceId, input.role, input.briefEvent, execId, input.dispatchedPart, now, input.name ?? null);
  return requireDelegation(db, execId);
}

/** Recent delegations first (oldest-created last); filters are ANDed. */
export function listDelegations(db: DatabaseSync, input: ListDelegationsInput = {}): DelegationRecord[] {
  if (input.status !== undefined && !DELEGATION_STATUSES.has(input.status)) {
    throw new RangeError(`Invalid delegation status: ${input.status}`);
  }
  const bounded = Math.max(1, Math.min(1000, Math.floor(input.limit ?? 20) || 20));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (input.botId !== undefined) {
    clauses.push("bot_id = ?");
    params.push(input.botId);
  }
  if (input.workspaceId !== undefined) {
    clauses.push("workspace_id = ?");
    params.push(input.workspaceId);
  }
  if (input.status !== undefined) {
    clauses.push("status = ?");
    params.push(input.status);
  }
  if (input.archived === true) {
    clauses.push("archived_at IS NOT NULL");
  } else if (input.archived === false) {
    clauses.push("archived_at IS NULL");
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT * FROM delegations ${where} ORDER BY created_at DESC, exec_id DESC LIMIT ?`,
    )
    .all(...params, bounded) as Array<Record<string, unknown>>;
  return rows.map(mapDelegation);
}

/**
 * The reconciliation scan: in-flight rows (`creating`/`running`) plus
 * terminal rows still awaiting delivery (`delivered = 0`), oldest first.
 * Cancelled rows are never scanned: they must never finish or deliver.
 */
export function listDelegationsNeedingReconciliation(
  db: DatabaseSync,
  input: {
    botId?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  } = {},
): DelegationRecord[] {
  const bounded = Math.max(1, Math.min(1000, Math.floor(input.limit ?? 1000) || 1000));
  const offset = Math.max(0, Math.floor(input.offset ?? 0) || 0);
  const params: Array<string | number> = [];
  // The Bot filter must parenthesize the whole OR: without parens AND
  // binds only to the second branch and other Bots' in-flight rows leak
  // into this Bot's scan.
  let where =
    "WHERE (status IN ('creating', 'running') OR (status IN ('done', 'failed', 'stopped') AND delivered = 0))";
  if (input.botId !== undefined) {
    where += " AND bot_id = ?";
    params.push(input.botId);
  }
  const rows = db
    .prepare(`SELECT * FROM delegations ${where} ORDER BY created_at ASC, exec_id ASC LIMIT ? OFFSET ?`)
    .all(...params, bounded, offset) as Array<Record<string, unknown>>;
  return rows.map(mapDelegation);
}

/**
 * Bind the execution session id right after `makeWorkspace` succeeds.
 * Only an in-flight row (`creating`/`running`) with no (or the same)
 * session takes it: a cancelled row is never rebound, and a second
 * session id never overwrites the first (no duplicate-session recovery).
 */
export function setDelegationExecSession(
  db: DatabaseSync,
  execId: string,
  execSession: string,
  now?: number,
): DelegationRecord {
  requireDelegation(db, execId);
  const session = requireNonEmpty(execSession, "execSession");
  void resolveNow(now);
  db.prepare(
    `UPDATE delegations SET exec_session = ?
     WHERE exec_id = ? AND status IN ('creating', 'running')
       AND (exec_session IS NULL OR exec_session = ?)`,
  ).run(session, execId, session);
  return requireDelegation(db, execId);
}

/**
 * Guarded status transition. Returns the updated record, or `undefined`
 * when the transition is not valid from the current status — above all
 * when the row is `cancelled` (the lock reconciliation must never break)
 * or already terminal. `ended_at` is stamped for terminal/cancelled
 * targets unless explicitly supplied; `result_event` is set when given.
 */
export function transitionDelegation(
  db: DatabaseSync,
  execId: string,
  input: TransitionDelegationInput,
): DelegationRecord | undefined {
  const current = requireDelegation(db, execId);
  if (!DELEGATION_STATUSES.has(input.to)) {
    throw new RangeError(`Invalid delegation status: ${input.to}`);
  }
  if (!DELEGATION_TRANSITIONS[current.status].includes(input.to)) return undefined;
  const now = resolveNow(input.now);
  const terminal = input.to === "done" || input.to === "failed" || input.to === "stopped" || input.to === "cancelled";
  const endedAt = input.endedAt !== undefined ? input.endedAt : terminal ? now : current.ended_at;
  // The SQL guard repeats the from-status so a concurrent cancel landing
  // between read and write can never be overwritten.
  const result = db
    .prepare(
      `UPDATE delegations
       SET status = ?, result_event = COALESCE(?, result_event), ended_at = ?
       WHERE exec_id = ? AND status = ?`,
    )
    .run(input.to, input.resultEvent ?? null, endedAt, execId, current.status);
  if (Number(result.changes) === 0) return undefined;
  return requireDelegation(db, execId);
}

/**
 * Lock a delegation as `cancelled`. Idempotent when already cancelled;
 * a no-op (returns the row unchanged) when already terminal
 * `done`/`failed`/`stopped` — callers report that status instead of
 * rewriting history. Once cancelled, no transition can leave the state.
 */
export function cancelDelegation(db: DatabaseSync, execId: string, now?: number): DelegationRecord {
  const current = requireDelegation(db, execId);
  if (current.status === "cancelled") return current;
  if (current.status === "done" || current.status === "failed" || current.status === "stopped") {
    return current;
  }
  const at = resolveNow(now);
  const result = db
    .prepare(
      "UPDATE delegations SET status = 'cancelled', ended_at = ? WHERE exec_id = ? AND status IN ('creating', 'running')",
    )
    .run(at, execId);
  if (Number(result.changes) === 0) {
    // Lost a race with a terminal transition: re-read and report truth.
    return requireDelegation(db, execId);
  }
  return requireDelegation(db, execId);
}

/** PR #19: the outcome of an `archiveDelegation` call for one row. */
export interface ArchiveDelegationResult {
  record: DelegationRecord;
  outcome: "archived" | "already_archived" | "not_terminal";
}

/**
 * Archive one TERMINAL delegation (done/failed/stopped/cancelled) by
 * stamping `archived_at`. Archiving never modifies `status`,
 * `delivered`, events, episodes, or the execution session, and never
 * deletes anything — history stays fully readable. Active
 * (`creating`/`running`) rows report `not_terminal` with no write;
 * re-archiving an already-archived row reports `already_archived` with
 * the original stamp unchanged. Returns `null` when no such row exists.
 */
export function archiveDelegation(
  db: DatabaseSync,
  execId: string,
  now?: number,
): ArchiveDelegationResult | null {
  const current = getDelegation(db, execId);
  if (!current) return null;
  if (current.status === "creating" || current.status === "running") {
    return { record: current, outcome: "not_terminal" };
  }
  if (current.archived_at !== null) {
    return { record: current, outcome: "already_archived" };
  }
  const at = resolveNow(now);
  const result = db
    .prepare(
      `UPDATE delegations SET archived_at = ?
       WHERE exec_id = ? AND archived_at IS NULL
         AND status IN ('done', 'failed', 'stopped', 'cancelled')`,
    )
    .run(at, execId);
  const record = requireDelegation(db, execId);
  // A concurrent archive landing between read and write keeps its own
  // (earlier) stamp; this call then honestly reports already_archived.
  return { record, outcome: Number(result.changes) === 0 ? "already_archived" : "archived" };
}

/**
 * Flip `delivered` 0 -> 1 for a terminal row. Strictly idempotent:
 * calling it on an already-delivered (or non-terminal/cancelled) row is
 * a no-op returning the row unchanged. `delivered = 1` means the
 * completion is accounted for: either it was pushed to the owning Bot
 * (the reconciler's delivery send succeeded) or the Bot already
 * observed it itself (`check_delegation` with an `execId`, or
 * `memory_read` returning the result event) — in both cases the
 * reconciler must not push a duplicate notice. Cancelled rows are
 * never delivered or marked.
 */
export function markDelegationDelivered(db: DatabaseSync, execId: string, now?: number): DelegationRecord {
  const current = requireDelegation(db, execId);
  void resolveNow(now);
  if (
    current.delivered === 1 ||
    (current.status !== "done" && current.status !== "failed" && current.status !== "stopped")
  ) {
    return current;
  }
  db.prepare(
    "UPDATE delegations SET delivered = 1 WHERE exec_id = ? AND delivered = 0 AND status IN ('done', 'failed', 'stopped')",
  ).run(execId);
  return requireDelegation(db, execId);
}

function findDelegationEpisode(
  db: DatabaseSync,
  delegation: DelegationRecord,
): EpisodeRecord | undefined {
  if (delegation.result_event == null) return undefined;
  const row = db
    .prepare("SELECT * FROM episodes WHERE start_event_id = ? AND end_event_id = ? ORDER BY id ASC LIMIT 1")
    .get(delegation.brief_event, delegation.result_event) as Record<string, unknown> | undefined;
  return row ? mapEpisode(row) : undefined;
}

/**
 * Atomically finish an in-flight delegation: append the `agent_result`
 * event, write the `agent_run` episode, and transition to the terminal
 * status (setting `result_event`/`ended_at`) in ONE transaction — a
 * crash mid-finish leaves either all of it or none of it, so recovery
 * can never duplicate the event/episode or lose the result anchor.
 *
 * Guarded by the same law as `transitionDelegation`: a `cancelled` row
 * is returned unchanged (`applied: false`, no event written); an
 * already-terminal row returns its existing event (creating the episode
 * if a manual transition skipped it) with `applied: false`.
 */
export function finishDelegation(
  db: DatabaseSync,
  execId: string,
  input: FinishDelegationInput,
): FinishDelegationResult {
  if (input.status !== "done" && input.status !== "failed" && input.status !== "stopped") {
    throw new RangeError(`Invalid terminal delegation status: ${input.status}`);
  }
  if (typeof input.content !== "string" || input.content.trim().length === 0) {
    throw new TypeError("finishDelegation requires non-empty content");
  }
  const now = resolveNow(input.now);
  return inTransaction(db, () => {
    const current = requireDelegation(db, execId);
    if (current.status === "cancelled") {
      return { delegation: current, event: undefined, episode: undefined, applied: false };
    }
    if (current.status === "done" || current.status === "failed" || current.status === "stopped") {
      const existingEvent =
        current.result_event != null ? getEvent(db, current.result_event) : undefined;
      let episode = findDelegationEpisode(db, current);
      if (existingEvent && !episode) {
        episode = createEpisode(db, {
          scope: "bot",
          workspaceId: current.workspace_id,
          botId: current.bot_id,
          sessionId: current.exec_session,
          kind: "agent_run",
          title: input.title ?? `Delegation ${current.exec_id} ${current.status}`,
          summary: input.summary ?? existingEvent.content.slice(0, 500),
          startEventId: current.brief_event,
          endEventId: existingEvent.id,
        });
      }
      return { delegation: current, event: existingEvent, episode, applied: false };
    }
    const event = appendEvent(db, {
      scope: "bot",
      workspaceId: current.workspace_id,
      botId: current.bot_id,
      sessionId: current.exec_session,
      actor: "agent",
      kind: "agent_result",
      content: input.content,
      meta: { exec_id: current.exec_id, status: input.status, role: current.role },
    });
    const episode = createEpisode(db, {
      scope: "bot",
      workspaceId: current.workspace_id,
      botId: current.bot_id,
      sessionId: current.exec_session,
      kind: "agent_run",
      title: input.title ?? `Delegation ${current.exec_id} ${input.status}`,
      summary: input.summary ?? input.content.slice(0, 500),
      startEventId: current.brief_event,
      endEventId: event.id,
    });
    const result = db
      .prepare(
        `UPDATE delegations
         SET status = ?, result_event = ?, ended_at = ?
         WHERE exec_id = ? AND status IN ('creating', 'running')`,
      )
      .run(input.status, event.id, now, execId);
    if (Number(result.changes) === 0) {
      // Status changed under us despite the immediate transaction: roll
      // the event/episode back with it (the caller retries next sweep).
      throw new Error(`Delegation ${execId} changed status during finish; rolled back`);
    }
    return { delegation: requireDelegation(db, execId), event, episode, applied: true };
  });
}
