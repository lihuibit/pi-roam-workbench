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
  ts              TEXT    NOT NULL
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
`;

export function applyPragmas(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
}

export function openDatabase(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  applyPragmas(db);
  db.exec(SCHEMA_SQL);
  return db;
}

export function openReadOnlyDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA query_only = ON");
  return db;
}
