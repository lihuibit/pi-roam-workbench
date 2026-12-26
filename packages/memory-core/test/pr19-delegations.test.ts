// PR #19: delegation `name` + `archived_at` columns, the idempotent
// migration from the PR #18-shaped table, `archiveDelegation`, and the
// `listDelegations` archived filter.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createTempMemory } from "./helpers.ts";
import { openMemory, type Memory } from "../src/index.ts";

function briefFor(memory: Memory): number {
  return memory.append({ actor: "bot", kind: "agent_task", content: "brief text", sessionId: "sess-bot" }).id;
}

function createWith(memory: Memory, name?: string | null) {
  return memory.createDelegation({
    botId: "planner",
    botSession: "sess-1",
    workspaceId: "ws-a",
    role: "dev",
    briefEvent: briefFor(memory),
    dispatchedPart: 1,
    ...(name !== undefined ? { name } : {}),
  });
}

describe("PR #19 delegation name/archive persistence", () => {
  it("migrates a PR #18-shaped delegations table: columns added, rows preserved NULL, reopen is a no-op", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-memory-pr19-"));
    const dbPath = join(root, "events.sqlite");
    try {
      const old = new DatabaseSync(dbPath);
      old.exec("PRAGMA journal_mode = WAL");
      // The exact pre-PR-19 delegations DDL (no name/archived_at).
      old.exec(`
CREATE TABLE delegations (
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
  ended_at        INTEGER
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY, ts TEXT NOT NULL, scope TEXT NOT NULL,
  workspace_id TEXT, bot_id TEXT, session_id TEXT,
  actor TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}', dedupe_key TEXT
);`);
      old
        .prepare("INSERT INTO events (id, ts, scope, workspace_id, bot_id, session_id, actor, kind, content) VALUES (1, ?, 'bot', 'ws-a', 'planner', 'sess-1', 'bot', 'agent_task', 'legacy brief')")
        .run("2026-01-01T00:00:00.000Z");
      old
        .prepare(
          "INSERT INTO delegations (exec_id, bot_id, bot_session, workspace_id, role, status, brief_event, request_id, delivered, dispatched_part, created_at) VALUES ('exec-legacy', 'planner', 'sess-1', 'ws-a', 'dev', 'done', 1, 'exec-legacy', 1, 1, 1000)",
        )
        .run();
      old.close();

      const memory = openMemory({ botId: "planner", workspaceId: "ws-a", root });
      try {
        const row = memory.getDelegation("exec-legacy");
        assert.ok(row, "legacy row preserved");
        assert.equal(row.name, null);
        assert.equal(row.archived_at, null);
        assert.equal(row.status, "done");
        assert.equal(memory.getEvent(1)?.content, "legacy brief");
      } finally {
        memory.close();
      }

      // Second open: migration is a no-op, data intact, new rows take a name.
      const reopened = openMemory({ botId: "planner", workspaceId: "ws-a", root });
      try {
        assert.equal(reopened.listDelegations().length, 1);
        const named = reopened.createDelegation({
          botId: "planner",
          botSession: "sess-1",
          workspaceId: "ws-a",
          role: "review",
          briefEvent: 1,
          dispatchedPart: 1,
          name: "月度预算开发",
        });
        assert.equal(named.name, "月度预算开发");
        assert.equal(named.archived_at, null);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("createDelegation stores name when given, NULL when omitted or null", () => {
    const tmp = createTempMemory();
    try {
      const named = createWith(tmp.memory, "Budget code review");
      assert.equal(named.name, "Budget code review");
      assert.equal(tmp.memory.getDelegation(named.exec_id)?.name, "Budget code review");
      assert.equal(createWith(tmp.memory).name, null);
      assert.equal(createWith(tmp.memory, null).name, null);
    } finally {
      tmp.cleanup();
    }
  });

  it("archiveDelegation: not_terminal for creating/running (no write), archived for every terminal status", () => {
    const tmp = createTempMemory();
    try {
      const memory = tmp.memory;

      const creating = createWith(memory, "w");
      const refusedCreating = memory.archiveDelegation(creating.exec_id, 5000);
      assert.equal(refusedCreating?.outcome, "not_terminal");
      assert.equal(memory.getDelegation(creating.exec_id)?.archived_at, null, "no write for creating");

      const running = createWith(memory);
      memory.transitionDelegation(running.exec_id, { to: "running" });
      assert.equal(memory.archiveDelegation(running.exec_id, 5000)?.outcome, "not_terminal");
      assert.equal(memory.getDelegation(running.exec_id)?.archived_at, null, "no write for running");

      for (const status of ["done", "failed", "stopped"] as const) {
        const row = createWith(memory);
        memory.finishDelegation(row.exec_id, { status, content: `result ${status}` });
        const archived = memory.archiveDelegation(row.exec_id, 6000);
        assert.equal(archived?.outcome, "archived", status);
        assert.equal(archived?.record.archived_at, 6000);
        assert.equal(archived?.record.status, status, "status untouched by archiving");
      }

      const cancelled = createWith(memory);
      memory.cancelDelegation(cancelled.exec_id);
      const archivedCancelled = memory.archiveDelegation(cancelled.exec_id, 7000);
      assert.equal(archivedCancelled?.outcome, "archived");
      assert.equal(archivedCancelled?.record.status, "cancelled");
      assert.equal(archivedCancelled?.record.delivered, 0, "delivered untouched");
    } finally {
      tmp.cleanup();
    }
  });

  it("archiveDelegation is idempotent: already_archived keeps the original stamp; missing row -> null", () => {
    const tmp = createTempMemory();
    try {
      const row = createWith(tmp.memory);
      tmp.memory.finishDelegation(row.exec_id, { status: "done", content: "fin" });
      const first = tmp.memory.archiveDelegation(row.exec_id, 1111);
      assert.equal(first?.outcome, "archived");
      const second = tmp.memory.archiveDelegation(row.exec_id, 2222);
      assert.equal(second?.outcome, "already_archived");
      assert.equal(second?.record.archived_at, 1111, "original archived_at unchanged");
      assert.equal(tmp.memory.archiveDelegation("exec-missing", 3333), null);
    } finally {
      tmp.cleanup();
    }
  });

  it("listDelegations archived filter: true only archived, false only unarchived, omitted both", () => {
    const tmp = createTempMemory();
    try {
      const memory = tmp.memory;
      const open = createWith(memory);
      const done = createWith(memory);
      memory.finishDelegation(done.exec_id, { status: "done", content: "fin" });
      const archivedRow = createWith(memory);
      memory.finishDelegation(archivedRow.exec_id, { status: "failed", content: "boom" });
      memory.archiveDelegation(archivedRow.exec_id, 9000);

      const ids = (rows: Array<{ exec_id: string }>) => rows.map((r) => r.exec_id).sort();
      assert.deepEqual(
        ids(memory.listDelegations({ archived: true })),
        [archivedRow.exec_id],
      );
      assert.deepEqual(
        ids(memory.listDelegations({ archived: false })),
        [done.exec_id, open.exec_id].sort(),
      );
      assert.equal(memory.listDelegations({}).length, 3);
      assert.equal(memory.listDelegations().length, 3);
    } finally {
      tmp.cleanup();
    }
  });
});
