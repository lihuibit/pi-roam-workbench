import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTempMemory } from "./helpers.ts";

describe("memory_search FTS5 trigram", () => {
  it("matches Chinese queries of 3+ characters and English substrings", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "端口镜像方案还在等用户确认",
      });
      tmp.memory.append({
        actor: "bot",
        kind: "message",
        content: "The port mirroring plan is waiting for review.",
      });
      tmp.memory.createEpisode({
        kind: "chat_segment",
        title: "验收口径讨论",
        summary: "用户给出三条检查标准",
        startEventId: 1,
        endEventId: 2,
      });

      const chinese = tmp.memory.memory_search({ query: "端口镜像", kind: "event" });
      assert.ok(chinese.some((hit) => hit.snippet.includes("端口镜像")));

      const chineseEpisode = tmp.memory.memory_search({ query: "验收口径", kind: "episode" });
      assert.ok(chineseEpisode.some((hit) => hit.snippet.includes("验收口径")));

      const english = tmp.memory.memory_search({ query: "mirroring", kind: "event" });
      assert.ok(english.some((hit) => hit.snippet.includes("mirroring")));

      const englishPartial = tmp.memory.memory_search({ query: "waiting", kind: "event" });
      assert.ok(englishPartial.some((hit) => hit.snippet.includes("waiting")));
    } finally {
      tmp.cleanup();
    }
  });
});
