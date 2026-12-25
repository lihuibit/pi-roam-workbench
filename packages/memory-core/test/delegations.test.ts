import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createTempMemory } from "./helpers.ts";
import { openMemory } from "../src/index.ts";

function briefFor(memory: ReturnType<typeof createTempMemory>["memory"]): number {
  return memory.append({ actor: "bot", kind: "agent_brief", content: "brief text", sessionId: "sess-bot" }).id;
}

describe("delegations table (PR-5)", () => {
  it("migrates a pre-PR-5 database: delegations appears, events are preserved", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-memory-old-"));
    const dbPath = join(root, "events.sqlite");
    try {
      const old = new DatabaseSync(dbPath);
      old.exec("PRAGMA journal_mode = WAL");
      old.exec(`CREATE TABLE events (
        id INTEGER PRIMARY KEY, ts TEXT NOT NULL, scope TEXT NOT NULL,
        workspace_id TEXT, bot_id TEXT, session_id TEXT,
        actor TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
        meta_json TEXT NOT NULL DEFAULT '{}'
      );`);
      old.prepare("INSERT INTO events (ts, scope, workspace_id, bot_id, session_id, actor, kind, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run("2026-01-01T00:00:00.000Z", "bot", "ws-a", "planner", "sess-1", "user", "message", "old event survives");
      old.close();

      const memory = openMemory({ botId: "planner", workspaceId: "ws-a", root });
      try {
        const preserved = memory.getEvent(1);
        assert.equal(preserved?.content, "old event survives");
        const briefId = briefFor(memory);
        const delegation = memory.createDelegation({
          botId: "planner",
          botSession: "sess-1",
          workspaceId: "ws-a",
          role: "dev",
          briefEvent: briefId,
          dispatchedPart: 1,
        });
        assert.equal(delegation.status, "creating");
        assert.equal(delegation.delivered, 0);
        assert.equal(delegation.request_id, delegation.exec_id);
        assert.equal(delegation.exec_session, null);
      } finally {
        memory.close();
      }

      // Reopening the migrated database is a no-op migration.
      const reopened = openMemory({ botId: "planner", workspaceId: "ws-a", root });
      try {
        assert.equal(reopened.listDelegations().length, 1);
        assert.equal(reopened.getEvent(1)?.content, "old event survives");
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces role/status/delivered constraints", () => {
    const tmp = createTempMemory();
    try {
      const briefId = briefFor(tmp.memory);
      assert.throws(
        () =>
          tmp.memory.createDelegation({
            botId: "planner",
            botSession: "sess-1",
            workspaceId: "ws-a",
            role: "bogus" as never,
            briefEvent: briefId,
            dispatchedPart: 1,
          }),
        /Invalid delegation role/,
      );
      assert.throws(
        () =>
          tmp.memory.createDelegation({
            botId: "planner",
            botSession: "sess-1",
            workspaceId: "ws-a",
            role: "dev",
            briefEvent: briefId,
            dispatchedPart: 0,
          }),
        /Invalid dispatchedPart/,
      );
      // Raw SQL proves the CHECK constraints themselves, not just validation.
      const db = new DatabaseSync(tmp.memory.dbPath);
      try {
        assert.throws(
          () =>
            db.prepare(
              "INSERT INTO delegations (exec_id, bot_id, bot_session, workspace_id, role, status, brief_event, request_id, delivered, dispatched_part, created_at) VALUES ('x1', 'planner', 's', 'ws-a', 'bogus', 'creating', 1, 'x1', 0, 1, 1)",
            ).run(),
          /CHECK constraint failed/,
        );
        assert.throws(
          () =>
            db.prepare(
              "INSERT INTO delegations (exec_id, bot_id, bot_session, workspace_id, role, status, brief_event, request_id, delivered, dispatched_part, created_at) VALUES ('x2', 'planner', 's', 'ws-a', 'dev', 'bogus', 1, 'x2', 0, 1, 1)",
            ).run(),
          /CHECK constraint failed/,
        );
        assert.throws(
          () =>
            db.prepare(
              "INSERT INTO delegations (exec_id, bot_id, bot_session, workspace_id, role, status, brief_event, request_id, delivered, dispatched_part, created_at) VALUES ('x3', 'planner', 's', 'ws-a', 'dev', 'creating', 1, 'x3', 2, 1, 1)",
            ).run(),
          /CHECK constraint failed/,
        );
      } finally {
        db.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("lifecycle: create -> exec session (binds once) -> running -> done -> delivered (idempotent)", () => {
    const tmp = createTempMemory();
    try {
      const memory = tmp.memory;
      const delegation = memory.createDelegation({
        botId: "planner",
        botSession: "sess-bot",
        workspaceId: "ws-a",
        role: "review",
        briefEvent: briefFor(memory),
        dispatchedPart: 2,
      });
      assert.match(delegation.exec_id, /^exec-/);
      assert.equal(delegation.dispatched_part, 2);

      const bound = memory.setDelegationExecSession(delegation.exec_id, "sess-exec");
      assert.equal(bound.exec_session, "sess-exec");
      const rebound = memory.setDelegationExecSession(delegation.exec_id, "sess-other");
      assert.equal(rebound.exec_session, "sess-exec", "a second session id never overwrites the first");

      assert.equal(memory.transitionDelegation(delegation.exec_id, { to: "done" })?.status, "done");
      assert.equal(memory.transitionDelegation(delegation.exec_id, { to: "running" }), undefined, "terminal rows never transition back");

      const delivered = memory.markDelegationDelivered(delegation.exec_id);
      assert.equal(delivered.delivered, 1);
      assert.equal(memory.markDelegationDelivered(delegation.exec_id).delivered, 1, "0 -> 1 is strictly idempotent");
      assert.equal(memory.listDelegationsNeedingReconciliation().length, 0, "delivered terminal rows leave the scan");
    } finally {
      tmp.cleanup();
    }
  });

  it("cancelled is a lock: no transition or finish ever overwrites it, and it never delivers", () => {
    const tmp = createTempMemory();
    try {
      const memory = tmp.memory;
      const delegation = memory.createDelegation({
        botId: "planner",
        botSession: "sess-bot",
        workspaceId: "ws-a",
        role: "dev",
        briefEvent: briefFor(memory),
        dispatchedPart: 1,
      });
      memory.setDelegationExecSession(delegation.exec_id, "sess-exec");
      memory.transitionDelegation(delegation.exec_id, { to: "running" });

      const cancelled = memory.cancelDelegation(delegation.exec_id);
      assert.equal(cancelled.status, "cancelled");
      assert.ok(cancelled.ended_at !== null);
      assert.equal(memory.cancelDelegation(delegation.exec_id).status, "cancelled", "cancel is idempotent");

      for (const to of ["done", "failed", "stopped", "running"] as const) {
        assert.equal(
          memory.transitionDelegation(delegation.exec_id, { to }),
          undefined,
          `cancelled -> ${to} must be refused`,
        );
      }
      const finished = memory.finishDelegation(delegation.exec_id, { status: "done", content: "late answer" });
      assert.equal(finished.applied, false);
      assert.equal(finished.delegation.status, "cancelled");
      assert.equal(finished.event, undefined, "finishing a cancelled row writes no result event");
      assert.equal(memory.markDelegationDelivered(delegation.exec_id).delivered, 0, "cancelled rows never deliver");
      assert.equal(memory.listDelegationsNeedingReconciliation().length, 0, "cancelled rows are never scanned");
      assert.equal(memory.listEpisodes({ botId: "planner" }).filter((e) => e.kind === "agent_run").length, 0);
    } finally {
      tmp.cleanup();
    }
  });

  it("cancel on a terminal row is a no-op returning the real status", () => {
    const tmp = createTempMemory();
    try {
      const memory = tmp.memory;
      const delegation = memory.createDelegation({
        botId: "planner",
        botSession: "sess-bot",
        workspaceId: "ws-a",
        role: "dev",
        briefEvent: briefFor(memory),
        dispatchedPart: 1,
      });
      const finished = memory.finishDelegation(delegation.exec_id, { status: "done", content: "all good" });
      assert.equal(finished.applied, true);
      const attempted = memory.cancelDelegation(delegation.exec_id);
      assert.equal(attempted.status, "done", "terminal status is preserved, not rewritten to cancelled");
    } finally {
      tmp.cleanup();
    }
  });

  it("finishDelegation is atomic and idempotent: one agent_result event + one agent_run episode", () => {
    const tmp = createTempMemory();
    try {
      const memory = tmp.memory;
      const briefId = briefFor(memory);
      const delegation = memory.createDelegation({
        botId: "planner",
        botSession: "sess-bot",
        workspaceId: "ws-a",
        role: "research",
        briefEvent: briefId,
        dispatchedPart: 1,
      });
      memory.setDelegationExecSession(delegation.exec_id, "sess-exec");

      const first = memory.finishDelegation(delegation.exec_id, { status: "done", content: "findings here" });
      assert.equal(first.applied, true);
      assert.equal(first.delegation.status, "done");
      assert.equal(first.delegation.result_event, first.event?.id);
      assert.ok(first.delegation.ended_at !== null);
      assert.equal(first.event?.kind, "agent_result");
      assert.equal(first.episode?.kind, "agent_run");
      assert.equal(first.episode?.start_event_id, briefId);
      assert.equal(first.episode?.end_event_id, first.event?.id);

      const second = memory.finishDelegation(delegation.exec_id, { status: "failed", content: "different" });
      assert.equal(second.applied, false, "a second finish never re-applies");
      assert.equal(second.delegation.status, "done");
      assert.equal(second.event?.id, first.event?.id, "the original result event is returned, not duplicated");
      assert.equal(memory.listEpisodes({ botId: "planner" }).filter((e) => e.kind === "agent_run").length, 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("reconciliation scan covers creating/running and undelivered terminal rows only", () => {
    const tmp = createTempMemory();
    try {
      const memory = tmp.memory;
      const make = (ended: "creating" | "running" | "done" | "cancelled") => {
        const delegation = memory.createDelegation({
          botId: "planner",
          botSession: "sess-bot",
          workspaceId: "ws-a",
          role: "dev",
          briefEvent: briefFor(memory),
          dispatchedPart: 1,
        });
        if (ended === "running" || ended === "done") {
          memory.setDelegationExecSession(delegation.exec_id, `sess-${delegation.exec_id}`);
          memory.transitionDelegation(delegation.exec_id, { to: "running" });
        }
        if (ended === "done") memory.finishDelegation(delegation.exec_id, { status: "done", content: "ok" });
        if (ended === "cancelled") memory.cancelDelegation(delegation.exec_id);
        return delegation.exec_id;
      };
      const creating = make("creating");
      const running = make("running");
      const done = make("done");
      make("cancelled");

      const scanned = memory.listDelegationsNeedingReconciliation().map((row) => row.exec_id);
      // Coverage is the point here; rows created within the same
      // millisecond share `created_at`, so scan order between them is
      // not deterministic (paging/ordering is covered separately).
      assert.deepEqual([...scanned].sort(), [creating, running, done].sort());
      assert.deepEqual(
        memory.listDelegations({ limit: 10 }).map((row) => row.status).sort(),
        ["cancelled", "creating", "done", "running"],
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("reconciliation scan: bot filter covers in-flight rows and paging lifts the old 100-row cap", () => {
    const tmp = createTempMemory();
    try {
      const briefId = briefFor(tmp.memory);
      const plannerIds: string[] = [];
      for (let i = 0; i < 105; i += 1) {
        const row = tmp.memory.createDelegation({
          botId: "planner",
          botSession: "sess-planner",
          workspaceId: "ws-a",
          role: "dev",
          briefEvent: briefId,
          dispatchedPart: 1,
        });
        plannerIds.push(row.exec_id);
      }
      for (let i = 0; i < 10; i += 1) {
        // Other Bot's in-flight rows must never leak into planner's scan
        // (the WHERE … OR … needs its parentheses around the bot filter).
        tmp.memory.createDelegation({
          botId: "other-bot",
          botSession: "sess-other",
          workspaceId: "ws-a",
          role: "dev",
          briefEvent: briefId,
          dispatchedPart: 1,
        });
      }

      const all = tmp.memory.listDelegationsNeedingReconciliation();
      assert.equal(all.length, 105, "default scan is no longer capped at 100 rows");
      assert.ok(all.every((row) => row.bot_id === "planner"), "bot filter applies to creating/running rows too");

      const page1 = tmp.memory.listDelegationsNeedingReconciliation(100, 0);
      const page2 = tmp.memory.listDelegationsNeedingReconciliation(100, 100);
      assert.equal(page1.length, 100);
      assert.equal(page2.length, 5);
      assert.deepEqual(new Set([...page1, ...page2].map((row) => row.exec_id)), new Set(plannerIds));
    } finally {
      tmp.cleanup();
    }
  });
});
