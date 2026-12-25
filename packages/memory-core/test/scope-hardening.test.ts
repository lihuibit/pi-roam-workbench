import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  memoryEpisodes,
  memoryRead,
  memorySearch,
  openDatabase,
  openMemory,
  visibilityClause,
} from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

describe("scope hardening (PR-2 QA)", () => {
  it("returns empty for scope=workspace when ctx.workspaceId is unbound", () => {
    const tmp = createTempMemory({ botId: "botA", workspaceId: "ws-a" });
    const unbound = openMemory({ botId: "botB", root: tmp.root });
    let db: ReturnType<typeof openDatabase> | undefined;
    try {
      const w1 = tmp.memory.append({
        scope: "workspace",
        actor: "user",
        kind: "message",
        content: "ws-alpha shared plan token",
      });
      const w2 = tmp.memory.append({
        scope: "workspace",
        actor: "bot",
        kind: "message",
        content: "ws-alpha shared plan followup",
      });
      tmp.memory.createEpisode({
        scope: "workspace",
        kind: "chat_segment",
        title: "ws alpha episode",
        summary: "shared workspace summary",
        startEventId: w1.id,
        endEventId: w2.id,
      });
      tmp.memory.createEpisode({
        kind: "chat_segment",
        title: "bot alpha episode",
        summary: "bot private summary",
        startEventId: w1.id,
        endEventId: w2.id,
      });

      // Positive control: the bound workspace sees its own rows.
      assert.equal(tmp.memory.memory_search({ query: "ws-alpha shared", scope: "workspace", kind: "event" }).length, 2);
      assert.equal(tmp.memory.memory_episodes({ scope: "workspace" }).length, 1);

      // A memory with no bound workspace must see nothing workspace-scoped,
      // instead of leaking every workspace's rows.
      assert.deepEqual(unbound.memory_search({ query: "ws-alpha shared", scope: "workspace", kind: "event" }), []);
      assert.deepEqual(unbound.memory_episodes({ scope: "workspace" }), []);
      assert.deepEqual(unbound.memory_search({ query: "ws-alpha shared" }), []);

      // Direct tool context with unbound/empty workspaceId: same guarantee.
      db = openDatabase(tmp.memory.dbPath);
      const ctx = { db, dbPath: tmp.memory.dbPath };
      assert.deepEqual(visibilityClause(ctx, "workspace"), { sql: "1 = 0", params: [] });
      assert.deepEqual(visibilityClause({ ...ctx, workspaceId: "" }, "workspace"), {
        sql: "1 = 0",
        params: [],
      });
      assert.deepEqual(visibilityClause(ctx, "bot"), { sql: "1 = 0", params: [] });
      assert.deepEqual(memoryEpisodes(ctx, { scope: "workspace" }), []);
      assert.deepEqual(memoryEpisodes(ctx, { scope: "bot" }), []);
      assert.deepEqual(memorySearch(ctx, { query: "ws-alpha shared", scope: "workspace" }), []);
    } finally {
      db?.close();
      unbound.close();
      tmp.cleanup();
    }
  });

  it("blocks memory_read of another bot's private events by guessed id, window, and session", () => {
    const tmp = createTempMemory({ botId: "botA", workspaceId: "ws-a" });
    const other = openMemory({ botId: "botB", workspaceId: "ws-b", root: tmp.root });
    try {
      const a1 = tmp.memory.append({
        actor: "user",
        kind: "message",
        sessionId: "sess-alpha",
        content: "alpha private one",
      });
      const b1 = other.append({
        actor: "user",
        kind: "message",
        sessionId: "sess-bravo",
        content: "bravo private one",
      });
      const a2 = tmp.memory.append({
        actor: "user",
        kind: "message",
        sessionId: "sess-alpha",
        content: "alpha private two",
      });
      const b2 = other.append({
        actor: "user",
        kind: "message",
        sessionId: "sess-bravo",
        content: "bravo private two",
      });

      // Guessed foreign event ids resolve to nothing.
      assert.deepEqual(other.memory_read({ event_id: a1.id }), { events: [] });
      assert.deepEqual(other.memory_read({ event_id: a2.id, before: 5, after: 5 }), { events: [] });
      assert.deepEqual(tmp.memory.memory_read({ event_id: b1.id }), { events: [] });

      // A wide window around B's own event contains no A events, even though
      // their ids interleave inside the requested range.
      const window = other.memory_read({ event_id: b1.id, before: 10, after: 10 });
      const ids = window.events.map((e) => e.id);
      assert.ok(ids.includes(b1.id));
      assert.ok(ids.includes(b2.id));
      assert.equal(ids.includes(a1.id), false);
      assert.equal(ids.includes(a2.id), false);
      assert.ok(window.events.every((e) => !e.content.includes("alpha")));
      assert.ok(window.events.every((e) => e.scope !== "bot" || e.bot_id === "botB"));

      // Foreign session reads are filtered too.
      assert.deepEqual(other.memory_read({ session_id: "sess-alpha" }), { events: [] });
      assert.equal(tmp.memory.memory_read({ session_id: "sess-alpha" }).events.length, 2);

      // Cross-workspace reads are blocked, global rows stay readable by all.
      const wsEvent = tmp.memory.append({
        scope: "workspace",
        actor: "user",
        kind: "message",
        content: "ws-a workspace note",
      });
      assert.deepEqual(other.memory_read({ event_id: wsEvent.id }), { events: [] });
      const wsWindow = tmp.memory.memory_read({ event_id: wsEvent.id });
      assert.ok(wsWindow.events.some((e) => e.id === wsEvent.id));
      assert.equal(wsWindow.events[wsWindow.events.length - 1]?.id, wsEvent.id);

      const globalEvent = tmp.memory.append({
        scope: "global",
        actor: "system",
        kind: "message",
        content: "global announcement",
      });
      const globalWindow = other.memory_read({ event_id: globalEvent.id, before: 0, after: 0 });
      assert.equal(globalWindow.events.length, 1);
      assert.equal(globalWindow.events[0]?.content, "global announcement");
    } finally {
      other.close();
      tmp.cleanup();
    }
  });

  it("blocks memory_read through a fully unbound tool context except global rows", () => {
    const tmp = createTempMemory({ botId: "botA", workspaceId: "ws-a" });
    let db: ReturnType<typeof openDatabase> | undefined;
    try {
      const priv = tmp.memory.append({
        actor: "user",
        kind: "message",
        sessionId: "sess-private",
        content: "unbound ctx secret",
      });
      const glob = tmp.memory.append({
        scope: "global",
        actor: "system",
        kind: "message",
        content: "unbound visible global",
      });

      db = openDatabase(tmp.memory.dbPath);
      const ctx = { db, dbPath: tmp.memory.dbPath };
      assert.deepEqual(memoryRead(ctx, { event_id: priv.id }), { events: [] });
      assert.deepEqual(memoryRead(ctx, { session_id: "sess-private" }), { events: [] });
      const read = memoryRead(ctx, { event_id: glob.id, before: 5, after: 5 });
      assert.deepEqual(read.events.map((e) => e.id), [glob.id]);
    } finally {
      db?.close();
      tmp.cleanup();
    }
  });

  it("QA2: memory_query cannot bypass scope via raw tables, main.* qualification, FTS or catalog", () => {
    const tmp = createTempMemory({ botId: "botA", workspaceId: "ws-a" });
    const other = openMemory({ botId: "botB", workspaceId: "ws-b", root: tmp.root });
    try {
      const a1 = tmp.memory.append({ actor: "user", kind: "message", content: "alpha query secret" });
      tmp.memory.append({
        scope: "workspace",
        actor: "user",
        kind: "message",
        content: "ws-a query secret",
      });
      tmp.memory.append({
        scope: "global",
        actor: "system",
        kind: "message",
        content: "shared global guidance",
      });
      const b1 = other.append({ actor: "user", kind: "message", content: "bravo query own" });
      tmp.memory.createEpisode({
        kind: "chat_segment",
        title: "alpha episode secret",
        summary: "alpha episode summary",
        startEventId: a1.id,
        endEventId: a1.id,
      });
      other.createEpisode({
        kind: "chat_segment",
        title: "bravo episode own",
        summary: "bravo episode summary",
        startEventId: b1.id,
        endEventId: b1.id,
      });

      // Unqualified tables resolve to scoped views: own + global only.
      const events = other.memory_query({ sql: "SELECT content FROM events ORDER BY id" });
      const contents = events.rows.map((r) => String(r.content));
      assert.deepEqual(contents, ["shared global guidance", "bravo query own"]);
      const episodes = other.memory_query({ sql: "SELECT title FROM episodes ORDER BY id" });
      assert.deepEqual(episodes.rows.map((r) => String(r.title)), ["bravo episode own"]);

      // Schema-qualified, quoted, FTS, catalog, and other raw tables: rejected.
      for (const sql of [
        "SELECT * FROM main.events",
        'SELECT * FROM "main"."events"',
        "SELECT * FROM [main].[events]",
        "SELECT * FROM main.episodes",
        "SELECT * FROM events_fts",
        "SELECT * FROM episodes_fts",
        "SELECT * FROM sqlite_master",
        "SELECT * FROM bot_sessions",
        "SELECT * FROM parts",
        "SELECT * FROM reflection_state",
      ]) {
        assert.throws(() => other.memory_query({ sql }), /rejected/i, sql);
      }

      // The owning bot still sees its own private + workspace + global rows,
      // and none of botB's.
      const own = tmp.memory.memory_query({ sql: "SELECT content FROM events ORDER BY id" });
      const ownContents = own.rows.map((r) => String(r.content));
      assert.ok(ownContents.includes("alpha query secret"));
      assert.ok(ownContents.includes("ws-a query secret"));
      assert.ok(ownContents.includes("shared global guidance"));
      assert.equal(ownContents.includes("bravo query own"), false);
    } finally {
      other.close();
      tmp.cleanup();
    }
  });
});
