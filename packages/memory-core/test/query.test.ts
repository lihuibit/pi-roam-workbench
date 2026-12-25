import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTempMemory } from "./helpers.ts";

describe("memory_query read-only enforcement", () => {
  it("allows SELECT and rejects writes, DDL, ATTACH, PRAGMA, and multi-statement SQL", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "hello query",
      });

      const ok = tmp.memory.memory_query({ sql: "SELECT id, content FROM events" });
      assert.equal(ok.rows.length, 1);
      assert.equal(ok.rows[0]?.content, "hello query");

      const withSelect = tmp.memory.memory_query({
        sql: "WITH recent AS (SELECT id FROM events) SELECT id FROM recent",
      });
      assert.equal(withSelect.rows.length, 1);

      const rejected = [
        "INSERT INTO events (ts, scope, actor, kind, content) VALUES ('t', 'bot', 'user', 'message', 'x')",
        "UPDATE events SET content = 'x'",
        "DELETE FROM events",
        "DROP TABLE events",
        "ATTACH DATABASE 'other.sqlite' AS other",
        "PRAGMA journal_mode = DELETE",
        "SELECT id FROM events; DROP TABLE events",
        "VACUUM",
        "BEGIN",
      ];

      for (const sql of rejected) {
        assert.throws(() => tmp.memory.memory_query({ sql }), /./, sql);
      }

      const stillThere = tmp.memory.memory_query({ sql: "SELECT count(*) AS n FROM events" });
      assert.equal(Number(stillThere.rows[0]?.n), 1);
    } finally {
      tmp.cleanup();
    }
  });
});
