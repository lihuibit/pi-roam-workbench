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

  it("rejects multi-statement bypasses hidden in strings and comments", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({ actor: "user", kind: "message", content: "guard target" });

      for (const sql of [
        "SELECT '--' AS x; DELETE FROM events",
        "SELECT '/*' AS x; DELETE FROM events; SELECT '*/'",
      ]) {
        assert.throws(() => tmp.memory.memory_query({ sql }), /single SQL statement/, sql);
      }

      assert.equal(tmp.memory.memory_query({ sql: "SELECT '--' AS x" }).rows[0]?.x, "--");
      assert.equal(tmp.memory.memory_query({ sql: "SELECT '/*' AS x" }).rows[0]?.x, "/*");
      assert.equal(tmp.memory.memory_query({ sql: "SELECT 'a; b' AS x" }).rows[0]?.x, "a; b");
      assert.equal(
        tmp.memory.memory_query({ sql: "SELECT 'it''s ; fine' AS x" }).rows[0]?.x,
        "it's ; fine",
      );
      assert.equal(
        Number(tmp.memory.memory_query({ sql: "SELECT 1 AS n -- ; DELETE FROM events" }).rows[0]?.n),
        1,
      );
      assert.equal(
        Number(tmp.memory.memory_query({ sql: "SELECT /* ; */ 1 AS n" }).rows[0]?.n),
        1,
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("allows SELECT replace(...) but rejects REPLACE INTO", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({ actor: "user", kind: "message", content: "replace target" });

      const ok = tmp.memory.memory_query({ sql: "SELECT replace('hello','l','L') AS r" });
      assert.equal(ok.rows[0]?.r, "heLLo");

      assert.throws(
        () =>
          tmp.memory.memory_query({
            sql: "REPLACE INTO events (ts, scope, actor, kind, content) VALUES ('t', 'bot', 'user', 'message', 'x')",
          }),
        /./,
      );
      assert.throws(
        () =>
          tmp.memory.memory_query({
            sql: "WITH t AS (SELECT 1 AS n) REPLACE INTO events (ts, scope, actor, kind, content) SELECT 't', 'bot', 'user', 'message', n FROM t",
          }),
        /./,
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("rejects table-valued pragma functions in SELECT queries", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({ actor: "user", kind: "message", content: "pragma guard target" });

      for (const sql of [
        "SELECT * FROM pragma_table_list",
        "SELECT * FROM pragma_table_info('events')",
        "SELECT * FROM pragma_database_list",
        "SELECT name FROM pragma_table_list WHERE name = 'events'",
        // Quoted-identifier forms must not slip past the guard.
        'SELECT * FROM "pragma_table_list"',
        "SELECT * FROM [pragma_table_list]",
        "SELECT * FROM `pragma_table_info`('events')",
        'WITH p AS (SELECT * FROM "pragma_database_list") SELECT * FROM p',
      ]) {
        assert.throws(() => tmp.memory.memory_query({ sql }), /PRAGMA/, sql);
      }

      // The word inside a string literal is data, not a pragma function.
      const ok = tmp.memory.memory_query({ sql: "SELECT 'pragma_table_list' AS label" });
      assert.equal(ok.rows[0]?.label, "pragma_table_list");
      const literal = tmp.memory.memory_query({ sql: "SELECT 'pragma_table_info' AS x" });
      assert.equal(literal.rows[0]?.x, "pragma_table_info");

      const stillThere = tmp.memory.memory_query({ sql: "SELECT count(*) AS n FROM events" });
      assert.equal(Number(stillThere.rows[0]?.n), 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("bounds results at 50 rows and reports truncation", () => {
    const tmp = createTempMemory();
    try {
      for (let i = 0; i < 60; i += 1) {
        tmp.memory.append({ actor: "user", kind: "message", content: `cap row ${i}` });
      }

      const res = tmp.memory.memory_query({ sql: "SELECT id, content FROM events ORDER BY id" });
      assert.equal(res.rows.length, 50);
      assert.equal(res.truncated, true);

      const few = tmp.memory.memory_query({ sql: "SELECT id FROM events ORDER BY id LIMIT 3" });
      assert.equal(few.rows.length, 3);
      assert.equal(few.truncated, false);
    } finally {
      tmp.cleanup();
    }
  });
});
