import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTempMemory } from "./helpers.ts";

describe("PR-1 QA follow-ups", () => {
  it("escapes LIKE wildcards on the episodes search path", () => {
    const tmp = createTempMemory();
    try {
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "普通事件一" });
      const e2 = tmp.memory.append({ actor: "user", kind: "message", content: "普通事件二" });
      const literal = tmp.memory.createEpisode({
        kind: "chat_segment",
        title: "完成率100%_备份",
        summary: "literal percent and underscore",
        startEventId: e1.id,
        endEventId: e2.id,
      });
      const decoy = tmp.memory.createEpisode({
        kind: "chat_segment",
        title: "完成率1000X备份",
        summary: "decoy that unescaped wildcards would match",
        startEventId: e1.id,
        endEventId: e2.id,
      });

      // Short queries (< 3 chars) take the LIKE fallback for episodes.
      // Escaped, % and _ are literals; unescaped they would hit the decoy.
      for (const query of ["%", "_", "%_", "0%"]) {
        const hits = tmp.memory.memory_search({ query, kind: "episode" });
        assert.deepEqual(
          hits.map((h) => h.id),
          [literal.id],
          `query ${JSON.stringify(query)} must only hit the literal episode (decoy=${decoy.id})`,
        );
      }

      // Same guarantee on the events LIKE path for completeness.
      tmp.memory.append({ actor: "user", kind: "message", content: "进度100%_done" });
      tmp.memory.append({ actor: "user", kind: "message", content: "进度1000Xdone" });
      const eventHits = tmp.memory.memory_search({ query: "%_", kind: "event" });
      assert.equal(eventHits.length, 1);
      assert.match(eventHits[0]?.snippet ?? "", /100%_done/);
    } finally {
      tmp.cleanup();
    }
  });

  it("returns positive FTS5 hits for queries containing \" * - and : characters", () => {
    const tmp = createTempMemory();
    try {
      const special = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: 'alpha "quoted" beta-gamma delta:epsilon *star* done: final',
      });
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "普通记录没有这些特殊符号",
      });
      tmp.memory.createEpisode({
        kind: "chat_segment",
        title: 'special "quoted" episode',
        summary: "beta-gamma delta:epsilon *star*",
        startEventId: special.id,
        endEventId: special.id,
      });

      // Queries >= 3 chars take the FTS5 phrase path; each special character
      // must remain a positive hit, not an error or an empty result.
      for (const query of ['"quoted"', "*star*", "beta-gamma", "delta:epsilon", "done: final", '"quoted']) {
        const hits = tmp.memory.memory_search({ query, kind: "event" });
        assert.ok(
          hits.some((h) => h.eventId === special.id && h.snippet.includes("alpha")),
          `FTS query ${JSON.stringify(query)} should hit`,
        );
      }

      // Single-character specials take the LIKE fallback and still hit.
      for (const query of ['"', "*", "-", ":"]) {
        const hits = tmp.memory.memory_search({ query, kind: "event" });
        assert.ok(
          hits.some((h) => h.eventId === special.id),
          `LIKE query ${JSON.stringify(query)} should hit`,
        );
      }

      // Episodes FTS path with the same characters.
      for (const query of ['"quoted"', "delta:epsilon", "*star*"]) {
        const hits = tmp.memory.memory_search({ query, kind: "episode" });
        assert.ok(hits.length >= 1, `episode FTS query ${JSON.stringify(query)} should hit`);
      }
    } finally {
      tmp.cleanup();
    }
  });
});
