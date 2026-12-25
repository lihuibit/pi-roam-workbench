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

  it("matches 1-2 character Chinese queries via the LIKE fallback", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "端口镜像方案还在等用户确认",
      });

      const one = tmp.memory.memory_search({ query: "端", kind: "event" });
      assert.ok(one.some((hit) => hit.snippet.includes("端口镜像")));

      const two = tmp.memory.memory_search({ query: "端口", kind: "event" });
      assert.ok(two.some((hit) => hit.snippet.includes("端口镜像")));
    } finally {
      tmp.cleanup();
    }
  });

  it("escapes LIKE wildcards in the fallback search", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "完成率100%达标_备份记录",
      });
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "普通记录没有特殊符号",
      });

      const percent = tmp.memory.memory_search({ query: "%", kind: "event" });
      assert.equal(percent.length, 1);
      assert.ok(percent[0]?.snippet.includes("%"));

      const underscore = tmp.memory.memory_search({ query: "_", kind: "event" });
      assert.equal(underscore.length, 1);
      assert.ok(underscore[0]?.snippet.includes("_"));

      const mixed = tmp.memory.memory_search({ query: "0%", kind: "event" });
      assert.ok(mixed.some((hit) => hit.snippet.includes("100%")));
    } finally {
      tmp.cleanup();
    }
  });

  it("tolerates FTS5 special characters in queries", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "waiting-list 方案 *重点* 端口镜像",
      });

      for (const query of ['"', "a*b", "port*", ":", "-", "端口:镜像", "*重点*"]) {
        assert.doesNotThrow(() => tmp.memory.memory_search({ query }), query);
      }

      const hits = tmp.memory.memory_search({ query: "waiting-list", kind: "event" });
      assert.ok(hits.some((hit) => hit.snippet.includes("waiting-list")));
    } finally {
      tmp.cleanup();
    }
  });
});
