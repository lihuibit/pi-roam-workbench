// Workspace (M1) and Bot (M2) registries: the plugin server is the sole
// writer. State lives in one SQLite database (WAL) under the data
// directory, beside the three memory layers it binds:
//
//   <dataDir>/global/                  user-level layer (all Bots)
//   <dataDir>/workspaces/<workspaceId>/ project-shared layer
//   <dataDir>/bots/<botId>/             Bot-private layer (isolated per Bot)
//
// AGENTS.md is probed by path only: existence is recorded, its contents
// are never read or copied into the registry.

import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  BotRecord,
  RegisterBotInput,
  RegisterWorkspaceInput,
  RegisterWorkspaceSessionInput,
  UpdateBotInput,
  UpdateWorkspaceInput,
  WorkspaceRecord,
  WorkspaceSessionRecord,
} from "./contract.ts";

export interface WorkbenchStoreOptions {
  /** Defaults to `~/.config/pi/workbench/`. */
  dataDir?: string;
}

const REGISTRY_SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id          TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  dir                   TEXT NOT NULL,
  default_dev_model     TEXT,
  default_review_model  TEXT,
  agents_md_path        TEXT
);
CREATE TABLE IF NOT EXISTS bots (
  bot_id         TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT '',
  workspace_id   TEXT NOT NULL REFERENCES workspaces (workspace_id),
  main_model     TEXT,
  reflect_model  TEXT,
  session_id     TEXT
);
CREATE INDEX IF NOT EXISTS bots_workspace ON bots (workspace_id);
CREATE TABLE IF NOT EXISTS workspace_sessions (
  session_record_id    TEXT PRIMARY KEY,
  workspace_id         TEXT NOT NULL REFERENCES workspaces (workspace_id),
  session_id           TEXT,
  title                TEXT,
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at           INTEGER NOT NULL,
  handed_off_to_bot_id TEXT
);
CREATE INDEX IF NOT EXISTS workspace_sessions_workspace ON workspace_sessions (workspace_id, status, created_at);
`;

// A registry id becomes exactly one path segment under its layer root, so
// it must be a single slug: no separators, dots, or leading punctuation
// that could traverse, collide, or hide (`..`, `a/b`, `a\\b`, `.hidden`).
const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Validates a registry id (`workspaceId`/`botId`) against path traversal. Returns it unchanged. */
export function assertSafeId(id: string, label: string): string {
  if (typeof id !== "string" || !SAFE_ID.test(id)) {
    throw new TypeError(
      `Invalid ${label}: ${JSON.stringify(id)} (expected a slug like "planner" or "tcsgw-td5")`,
    );
  }
  return id;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** Absolute, normalized form of a configured directory. */
function normalizeDir(dir: string): string {
  if (typeof dir !== "string" || dir.trim().length === 0) {
    throw new TypeError("dir must be a non-empty string");
  }
  return resolve(expandHome(dir.trim()));
}

function requireName(name: string): string {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new TypeError("name must be a non-empty string");
  }
  return name.trim();
}

function optionalModel(value: string | null | undefined): string | null {
  if (value == null) return null;
  if (typeof value !== "string") throw new TypeError("model must be a string or null");
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function optionalRole(value: string | undefined): string {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new TypeError("role must be a string");
  return value.trim();
}

/** `<dir>/AGENTS.md` when that file exists, else null. Existence only: never reads the file. */
function probeAgentsMd(dir: string): string | null {
  const candidate = join(dir, "AGENTS.md");
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function mapWorkspace(row: Record<string, unknown>): WorkspaceRecord {
  return {
    workspaceId: String(row.workspace_id),
    name: String(row.name),
    dir: String(row.dir),
    defaultDevModel: (row.default_dev_model as string | null) ?? null,
    defaultReviewModel: (row.default_review_model as string | null) ?? null,
    agentsMdPath: (row.agents_md_path as string | null) ?? null,
  };
}

function mapWorkspaceSession(row: Record<string, unknown>): WorkspaceSessionRecord {
  return {
    sessionRecordId: String(row.session_record_id),
    workspaceId: String(row.workspace_id),
    sessionId: (row.session_id as string | null) ?? null,
    title: (row.title as string | null) ?? null,
    status: row.status === "archived" ? "archived" : "active",
    createdAt: Number(row.created_at),
    handedOffToBotId: (row.handed_off_to_bot_id as string | null) ?? null,
  };
}

function mapBot(row: Record<string, unknown>): BotRecord {
  return {
    botId: String(row.bot_id),
    name: String(row.name),
    role: String(row.role),
    workspaceId: String(row.workspace_id),
    mainModel: (row.main_model as string | null) ?? null,
    reflectModel: (row.reflect_model as string | null) ?? null,
    sessionId: (row.session_id as string | null) ?? null,
  };
}

export class WorkbenchStore {
  readonly dataDir: string;
  readonly databasePath: string;
  private readonly db: DatabaseSync;

  constructor(options: WorkbenchStoreOptions = {}) {
    this.dataDir = normalizeDir(options.dataDir ?? join(homedir(), ".config", "pi", "workbench"));
    this.databasePath = join(this.dataDir, "registry.sqlite");
    mkdirSync(this.globalDir(), { recursive: true });
    mkdirSync(join(this.dataDir, "workspaces"), { recursive: true });
    mkdirSync(join(this.dataDir, "bots"), { recursive: true });
    this.db = new DatabaseSync(this.databasePath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(REGISTRY_SCHEMA);
    this.refreshAgentsMdPaths();
  }

  close(): void {
    this.db.close();
  }

  // -- three-layer directories -------------------------------------------

  globalDir(): string {
    return join(this.dataDir, "global");
  }

  workspaceDir(workspaceId: string): string {
    return this.layerDir("workspaces", workspaceId, "workspaceId");
  }

  botDir(botId: string): string {
    return this.layerDir("bots", botId, "botId");
  }

  private layerDir(layer: "workspaces" | "bots", id: string, label: string): string {
    assertSafeId(id, label);
    const base = resolve(join(this.dataDir, layer));
    const dir = resolve(join(base, id));
    if (!dir.startsWith(`${base}${sep}`)) {
      throw new TypeError(`Invalid ${label}: ${JSON.stringify(id)} escapes its layer directory`);
    }
    return dir;
  }

  // -- workspaces (M1) -----------------------------------------------------

  registerWorkspace(input: RegisterWorkspaceInput): WorkspaceRecord {
    const workspaceId = assertSafeId(input.workspaceId, "workspaceId");
    if (this.getWorkspace(workspaceId)) {
      throw new Error(`Workspace already registered: ${workspaceId}`);
    }
    const dir = normalizeDir(input.dir);
    this.db
      .prepare(
        `INSERT INTO workspaces
           (workspace_id, name, dir, default_dev_model, default_review_model, agents_md_path)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        workspaceId,
        requireName(input.name),
        dir,
        optionalModel(input.defaultDevModel),
        optionalModel(input.defaultReviewModel),
        probeAgentsMd(dir),
      );
    mkdirSync(this.workspaceDir(workspaceId), { recursive: true });
    return this.requireWorkspace(workspaceId);
  }

  getWorkspace(workspaceId: string): WorkspaceRecord | undefined {
    assertSafeId(workspaceId, "workspaceId");
    const row = this.db.prepare("SELECT * FROM workspaces WHERE workspace_id = ?").get(workspaceId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapWorkspace(row) : undefined;
  }

  listWorkspaces(): WorkspaceRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM workspaces ORDER BY workspace_id ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapWorkspace);
  }

  updateWorkspace(workspaceId: string, patch: UpdateWorkspaceInput): WorkspaceRecord {
    const current = this.requireWorkspace(workspaceId);
    const dir = patch.dir !== undefined ? normalizeDir(patch.dir) : current.dir;
    this.db
      .prepare(
        `UPDATE workspaces
         SET name = ?, dir = ?, default_dev_model = ?, default_review_model = ?, agents_md_path = ?
         WHERE workspace_id = ?`,
      )
      .run(
        patch.name !== undefined ? requireName(patch.name) : current.name,
        dir,
        patch.defaultDevModel !== undefined ? optionalModel(patch.defaultDevModel) : current.defaultDevModel,
        patch.defaultReviewModel !== undefined
          ? optionalModel(patch.defaultReviewModel)
          : current.defaultReviewModel,
        dir === current.dir ? current.agentsMdPath : probeAgentsMd(dir),
        current.workspaceId,
      );
    return this.requireWorkspace(current.workspaceId);
  }

  /** Deletes the registry row only; the workspace memory layer on disk is kept. */
  removeWorkspace(workspaceId: string): void {
    const current = this.requireWorkspace(workspaceId);
    const bound = this.db.prepare("SELECT COUNT(*) AS n FROM bots WHERE workspace_id = ?").get(current.workspaceId) as {
      n: number | bigint;
    };
    if (Number(bound.n) > 0) {
      throw new Error(`Workspace ${current.workspaceId} still has Bots bound; remove them first`);
    }
    const sessions = this.db
      .prepare("SELECT COUNT(*) AS n FROM workspace_sessions WHERE workspace_id = ?")
      .get(current.workspaceId) as { n: number | bigint };
    if (Number(sessions.n) > 0) {
      throw new Error(`Workspace ${current.workspaceId} still has Agent Sessions; archive/remove them first`);
    }
    this.db.prepare("DELETE FROM workspaces WHERE workspace_id = ?").run(current.workspaceId);
  }

  // -- bots (M2) -----------------------------------------------------------

  registerBot(input: RegisterBotInput): BotRecord {
    const botId = assertSafeId(input.botId, "botId");
    const workspaceId = assertSafeId(input.workspaceId, "workspaceId");
    if (this.getBot(botId)) throw new Error(`Bot already registered: ${botId}`);
    this.requireWorkspace(workspaceId);
    this.db
      .prepare(
        `INSERT INTO bots (bot_id, name, role, workspace_id, main_model, reflect_model, session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        botId,
        requireName(input.name),
        optionalRole(input.role),
        workspaceId,
        optionalModel(input.mainModel),
        optionalModel(input.reflectModel),
        optionalModel(input.sessionId),
      );
    mkdirSync(this.botDir(botId), { recursive: true });
    return this.requireBot(botId);
  }

  getBot(botId: string): BotRecord | undefined {
    assertSafeId(botId, "botId");
    const row = this.db.prepare("SELECT * FROM bots WHERE bot_id = ?").get(botId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapBot(row) : undefined;
  }

  listBots(): BotRecord[] {
    const rows = this.db.prepare("SELECT * FROM bots ORDER BY bot_id ASC").all() as Array<
      Record<string, unknown>
    >;
    return rows.map(mapBot);
  }

  updateBot(botId: string, patch: UpdateBotInput): BotRecord {
    const current = this.requireBot(botId);
    const workspaceId =
      patch.workspaceId !== undefined ? assertSafeId(patch.workspaceId, "workspaceId") : current.workspaceId;
    if (workspaceId !== current.workspaceId) this.requireWorkspace(workspaceId);
    this.db
      .prepare(
        `UPDATE bots
         SET name = ?, role = ?, workspace_id = ?, main_model = ?, reflect_model = ?, session_id = ?
         WHERE bot_id = ?`,
      )
      .run(
        patch.name !== undefined ? requireName(patch.name) : current.name,
        patch.role !== undefined ? optionalRole(patch.role) : current.role,
        workspaceId,
        patch.mainModel !== undefined ? optionalModel(patch.mainModel) : current.mainModel,
        patch.reflectModel !== undefined ? optionalModel(patch.reflectModel) : current.reflectModel,
        patch.sessionId !== undefined ? optionalModel(patch.sessionId) : current.sessionId,
        current.botId,
      );
    return this.requireBot(current.botId);
  }

  /** Deletes the registry row only; the Bot-private memory layer on disk is kept. */
  removeBot(botId: string): void {
    const current = this.requireBot(botId);
    this.db.prepare("DELETE FROM bots WHERE bot_id = ?").run(current.botId);
  }

  /**
   * Binds the Bot's long-lived session id (see `WorkbenchServer.ensureBotSession`).
   * Compare-and-swap: only an unbound row takes the new id (`session_id IS NULL`),
   * so a cross-instance race can never overwrite an already-bound session; the
   * loser re-reads and returns the persisted id. Explicit rebinding goes
   * through `updateBot`.
   */
  bindBotSessionId(botId: string, sessionId: string): BotRecord {
    const current = this.requireBot(botId);
    const bound = optionalModel(sessionId);
    if (bound === null) throw new TypeError("sessionId must be a non-empty string");
    const result = this.db
      .prepare("UPDATE bots SET session_id = ? WHERE bot_id = ? AND session_id IS NULL")
      .run(bound, current.botId);
    if (Number(result.changes) === 0) {
      // Lost a cross-instance race: another writer bound first, keep theirs.
      return this.requireBot(current.botId);
    }
    return this.requireBot(current.botId);
  }

  // -- workspace Agent Sessions (first-class, Bot-independent) -------------
  //
  // A user-created Agent Session under a Workspace: a real Pi Roam
  // session bound to the Workspace's local directory, with NO Bot
  // attached. It is a normal coding session in that folder — it never
  // gets Bot memory injection or steward state (no `bot_sessions`
  // row, no Bot-private layer). `sessionId` is null only between the
  // registry insert and the host `makeWorkspace` bind (the same
  // two-step creation Bots use); a failed creation removes the row.

  registerWorkspaceSession(input: RegisterWorkspaceSessionInput): WorkspaceSessionRecord {
    const sessionRecordId = assertSafeId(input.sessionRecordId, "sessionRecordId");
    const workspaceId = assertSafeId(input.workspaceId, "workspaceId");
    if (this.getWorkspaceSession(sessionRecordId)) {
      throw new Error(`Workspace session already registered: ${sessionRecordId}`);
    }
    this.requireWorkspace(workspaceId);
    const title =
      typeof input.title === "string" && input.title.trim().length > 0 ? input.title.trim() : null;
    this.db
      .prepare(
        `INSERT INTO workspace_sessions
           (session_record_id, workspace_id, session_id, title, status, created_at, handed_off_to_bot_id)
         VALUES (?, ?, ?, ?, 'active', ?, NULL)`,
      )
      .run(sessionRecordId, workspaceId, optionalModel(input.sessionId), title, Date.now());
    return this.requireWorkspaceSession(sessionRecordId);
  }

  getWorkspaceSession(sessionRecordId: string): WorkspaceSessionRecord | undefined {
    assertSafeId(sessionRecordId, "sessionRecordId");
    const row = this.db
      .prepare("SELECT * FROM workspace_sessions WHERE session_record_id = ?")
      .get(sessionRecordId) as Record<string, unknown> | undefined;
    return row ? mapWorkspaceSession(row) : undefined;
  }

  listWorkspaceSessions(workspaceId: string, includeArchived = false): WorkspaceSessionRecord[] {
    assertSafeId(workspaceId, "workspaceId");
    this.requireWorkspace(workspaceId);
    const rows = (
      includeArchived
        ? this.db
            .prepare(
              "SELECT * FROM workspace_sessions WHERE workspace_id = ? ORDER BY created_at ASC, session_record_id ASC",
            )
            .all(workspaceId)
        : this.db
            .prepare(
              "SELECT * FROM workspace_sessions WHERE workspace_id = ? AND status = 'active' ORDER BY created_at ASC, session_record_id ASC",
            )
            .all(workspaceId)
    ) as Array<Record<string, unknown>>;
    return rows.map(mapWorkspaceSession);
  }

  /**
   * Binds the Pi Roam session id once created (compare-and-swap like
   * `bindBotSessionId`: only an unbound row takes the new id).
   */
  bindWorkspaceSessionId(sessionRecordId: string, sessionId: string): WorkspaceSessionRecord {
    const current = this.requireWorkspaceSession(sessionRecordId);
    const bound = optionalModel(sessionId);
    if (bound === null) throw new TypeError("sessionId must be a non-empty string");
    const result = this.db
      .prepare("UPDATE workspace_sessions SET session_id = ? WHERE session_record_id = ? AND session_id IS NULL")
      .run(bound, current.sessionRecordId);
    if (Number(result.changes) === 0) {
      return this.requireWorkspaceSession(current.sessionRecordId);
    }
    return this.requireWorkspaceSession(current.sessionRecordId);
  }

  /** Archives the session (status flip only; the Pi Roam session itself is untouched). */
  archiveWorkspaceSession(sessionRecordId: string): WorkspaceSessionRecord {
    const current = this.requireWorkspaceSession(sessionRecordId);
    this.db
      .prepare("UPDATE workspace_sessions SET status = 'archived' WHERE session_record_id = ?")
      .run(current.sessionRecordId);
    return this.requireWorkspaceSession(current.sessionRecordId);
  }

  /** Records that this Agent Session was handed off to a Bot for follow-up. */
  markWorkspaceSessionHandedOff(sessionRecordId: string, botId: string): WorkspaceSessionRecord {
    const current = this.requireWorkspaceSession(sessionRecordId);
    assertSafeId(botId, "botId");
    this.db
      .prepare("UPDATE workspace_sessions SET handed_off_to_bot_id = ? WHERE session_record_id = ?")
      .run(botId, current.sessionRecordId);
    return this.requireWorkspaceSession(current.sessionRecordId);
  }

  /** Deletes the registry row only (creation rollback of a still-unbound row). */
  removeWorkspaceSession(sessionRecordId: string): void {
    const current = this.requireWorkspaceSession(sessionRecordId);
    this.db.prepare("DELETE FROM workspace_sessions WHERE session_record_id = ?").run(current.sessionRecordId);
  }

  private requireWorkspaceSession(sessionRecordId: string): WorkspaceSessionRecord {
    const record = this.getWorkspaceSession(sessionRecordId);
    if (!record) throw new Error(`Unknown workspace session: ${sessionRecordId}`);
    return record;
  }

  // -- internals -----------------------------------------------------------

  private requireWorkspace(workspaceId: string): WorkspaceRecord {
    const workspace = this.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`Unknown workspace: ${workspaceId}`);
    return workspace;
  }

  private requireBot(botId: string): BotRecord {
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`Unknown bot: ${botId}`);
    return bot;
  }

  /** Re-probes every workspace on open, so an AGENTS.md created/removed while closed is reflected. */
  private refreshAgentsMdPaths(): void {
    const rows = this.db.prepare("SELECT workspace_id, dir, agents_md_path FROM workspaces").all() as Array<
      Record<string, unknown>
    >;
    const update = this.db.prepare("UPDATE workspaces SET agents_md_path = ? WHERE workspace_id = ?");
    for (const row of rows) {
      const probed = probeAgentsMd(String(row.dir));
      if (probed !== (row.agents_md_path as string | null)) {
        update.run(probed, String(row.workspace_id));
      }
    }
  }
}
