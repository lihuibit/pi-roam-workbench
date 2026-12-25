import { randomUUID } from "node:crypto";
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
  pending_compaction TEXT,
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

export function openDatabase(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  applyPragmas(db);
  db.exec(SCHEMA_SQL);
  migrateEpisodesSourceColumn(db);
  migrateBotSessionsColumns(db);
  migrateStewardOperationColumns(db);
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
         pending_compaction = NULL,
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
           base_tokens = 0, state = 'normal', pending_rollover = NULL,
           pending_compaction = NULL, updated_at = ?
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

/** Take (or renew) the lease on an in-flight operation in an implicit transaction step. */
function acquireLease(
  db: DatabaseSync,
  operation: StewardOperationRecord,
  ownerToken: string | null,
  leaseExpiresAt: number,
  nextState?: StewardOperationState,
): StewardOperationRecord {
  db.prepare(
    `UPDATE steward_operations
     SET owner_token = COALESCE(?, owner_token), lease_expires_at = ?, state = ?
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
        return {
          operation: acquireLease(db, existing, ownerToken, expires, "claimed"),
          granted: true,
        };
      }
      const ownedByCaller =
        existing.owner_token === null || ownerToken === null || existing.owner_token === ownerToken;
      if (!ownedByCaller && !leaseExpired(existing, now)) {
        return { operation: existing, granted: false };
      }
      // Same-owner resume/renew, or takeover of an expired lease.
      return { operation: acquireLease(db, existing, ownerToken, expires), granted: true };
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
        const adoptable = operation.action === input.action && input.initialState !== "pending";
        if (!adoptable) return { operation, granted: false };
        return {
          operation: acquireLease(db, operation, ownerToken, expires, "claimed"),
          granted: true,
        };
      }
      // claimed/executed: takeover only after lease expiry, same action.
      if (operation.action === input.action && leaseExpired(operation, now)) {
        return { operation: acquireLease(db, operation, ownerToken, expires), granted: true };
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
