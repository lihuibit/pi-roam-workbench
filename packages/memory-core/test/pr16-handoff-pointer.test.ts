import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildHandoffPack, formatHandoffPack, type HandoffPack } from "../src/index.ts";

function packWithPart(part: number | null | undefined): Omit<HandoffPack, "text"> {
  return {
    part,
    epoch: 1,
    currentGoal: "goal",
    keyDecisions: [],
    constraints: [],
    openItems: [],
    nextStep: "next",
    runningAgents: [],
    evidenceAnchors: [],
  } as Omit<HandoffPack, "text">;
}

describe("PR #16 §1: handoff pack previous-segment pointer", () => {
  it("part 1 emits memory_read part=1 (not omitted, not part=0)", () => {
    const text = formatHandoffPack(packWithPart(1));
    assert.ok(text.includes("- 上一段原文：memory_read part=1"));
    assert.ok(!text.includes("memory_read part=0"));
  });

  it("part 2 emits memory_read part=2", () => {
    const text = formatHandoffPack(packWithPart(2));
    assert.ok(text.includes("- 上一段原文：memory_read part=2"));
    assert.ok(!text.includes("- 上一段原文：memory_read part=1"));
  });

  it("part undefined/null omits the previous-segment line", () => {
    for (const part of [undefined, null] as const) {
      const text = formatHandoffPack(packWithPart(part));
      assert.ok(!text.includes("上一段原文"), `part=${String(part)} must omit the line`);
    }
  });

  it("buildHandoffPack carries the corrected pointer through", () => {
    assert.ok(buildHandoffPack({ part: 1 }).text.includes("- 上一段原文：memory_read part=1"));
    assert.ok(buildHandoffPack({ part: 2 }).text.includes("- 上一段原文：memory_read part=2"));
    assert.ok(!buildHandoffPack({}).text.includes("上一段原文"));
  });
});
