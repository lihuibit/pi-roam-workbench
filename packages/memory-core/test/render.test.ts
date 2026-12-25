import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTempMemory } from "./helpers.ts";

describe("context assembler", () => {
  it("returns byte-identical staticPrefix and epochSnapshot within an epoch and refreshes after epoch bumps", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.saveConventions("- 方案没经我确认之前，不要派 Agent 去改代码。\n");
      const event = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "先看方案对比",
      });
      tmp.memory.rewriteCognition(`# 认知\n\n- 用户倾向先看方案对比 [#e${event.id}]\n`);
      tmp.memory.createEpisode({
        kind: "chat_segment",
        title: "方案讨论",
        summary: "比较两种端口镜像方案",
        startEventId: event.id,
        endEventId: event.id,
      });

      const first = tmp.memory.render(1);
      const second = tmp.memory.render(1);
      assert.equal(first.staticPrefix, second.staticPrefix);
      assert.equal(first.epochSnapshot, second.epochSnapshot);
      assert.equal(first.deltaTail, "");
      assert.match(first.staticPrefix, /方案没经我确认之前/);
      assert.match(first.epochSnapshot, /用户倾向先看方案对比/);
      assert.match(first.epochSnapshot, /方案讨论/);

      tmp.memory.rewriteCognition(`# 认知\n\n- 用户已经确认方案 [#e${event.id}]\n`);
      const midEpoch = tmp.memory.render(1);
      assert.equal(midEpoch.staticPrefix, first.staticPrefix);
      assert.equal(midEpoch.epochSnapshot, first.epochSnapshot);
      assert.match(midEpoch.deltaTail, /用户已经确认方案/);

      const next = tmp.memory.render(2);
      assert.notEqual(next.epochSnapshot, first.epochSnapshot);
      assert.match(next.epochSnapshot, /用户已经确认方案/);
      assert.equal(next.staticPrefix, first.staticPrefix);

      const again = tmp.memory.render(2);
      assert.equal(again.staticPrefix, next.staticPrefix);
      assert.equal(again.epochSnapshot, next.epochSnapshot);
    } finally {
      tmp.cleanup();
    }
  });
});
