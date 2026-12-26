import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCheckpointGuidance, buildHandoffPack } from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

const LAYERS = {
  global: "# 用户级约定\n\n- 全局规则：汇报先说结论。\n",
  workspace: "# 工作区约定\n\n- 不要动现有 show 命令的输出格式 [#e7]\n",
  bot: "# 本 Bot 约定\n\n- 不要 force push\n- 方案确认前不要派活\n",
};

describe("PR-13 handoff pack structure", () => {
  it("carries every required section with event anchors and verbatim layers", () => {
    const pack = buildHandoffPack({
      part: 3,
      epoch: 5,
      currentGoal: "完成端口镜像统计 [#e1180]",
      keyDecisions: [{ text: "沿用 SAI 计数器口径", eventId: 1186 }],
      runningAgents: [{ execId: "exec-3f2a", role: "dev", status: "running", briefEvent: 1204 }],
      openItems: ["等 exec-3f2a 修完验收指出的 2 项"],
      nextStep: "exec-3f2a 回报后，重新派验收",
      verbatimConventions: LAYERS,
    });
    assert.match(pack.text, /^\[Handoff · part 3 · epoch 5\]/m);
    assert.match(pack.text, /这是上一段留下的交接记录，不是用户的新消息/);
    for (const heading of [
      "## 当前目标",
      "## 进行中的执行 Agent",
      "## 关键决定",
      "## 用户约束（原话）",
      "## 未完成",
      "## 下一步",
      "## 去哪里查",
    ]) {
      assert.ok(pack.text.includes(heading), `missing heading ${heading}`);
    }
    assert.match(pack.text, /\[#e1180\]/);
    assert.match(pack.text, /exec-3f2a/);
    assert.match(pack.text, /memory_read part=3/);
    assert.match(pack.text, /memory_search/);
    // Verbatim: each layer's exact file text appears byte-for-byte.
    for (const layer of [LAYERS.global, LAYERS.workspace, LAYERS.bot]) {
      assert.ok(pack.text.includes(layer.replace(/\s+$/, "")), "verbatim layer missing");
    }
    assert.ok(pack.evidenceAnchors.includes(7), "anchors parsed from verbatim text");
  });

  it("the budget trimmer never drops or mangles verbatim conventions", () => {
    const pack = buildHandoffPack(
      {
        part: 1,
        epoch: 1,
        currentGoal: "x".repeat(4000),
        constraints: Array.from({ length: 40 }, (_, i) => `约束 ${i} ${"条件".repeat(30)}`),
        verbatimConventions: LAYERS,
      },
      { maxTokens: 60 },
    );
    for (const layer of [LAYERS.global, LAYERS.workspace, LAYERS.bot]) {
      assert.ok(pack.text.includes(layer.replace(/\s+$/, "")), "verbatim survived trimming");
    }
  });

  it("checkpoint guidance carries the verbatim conventions section", () => {
    const guidance = buildCheckpointGuidance({
      currentGoal: "端口镜像",
      verbatimConventions: LAYERS,
    });
    assert.ok(guidance.includes("## 用户约束（原话）"));
    assert.ok(guidance.includes(LAYERS.bot.replace(/\s+$/, "")));
    assert.ok(guidance.includes(LAYERS.workspace.replace(/\s+$/, "")));
  });
});

describe("PR-13 steward rollover triggers", () => {
  it("idle_boundary rolls over at a boundary and defers mid-turn", async () => {
    const tmp = createTempMemory({ workspaceId: "ws-a" });
    try {
      const memory = tmp.memory;
      memory.ensureBotSession({ sessionId: "sess-1" });
      const steward = memory.createSteward();
      const atBoundary = await steward.decide({
        contextTokens: 10,
        turnInProgress: false,
        rolloverTrigger: "idle_boundary",
      });
      assert.equal(atBoundary.action, "switch");
      assert.match(atBoundary.reason, /^idle_boundary:/);
      const midTurn = await steward.decide({
        contextTokens: 10,
        turnInProgress: true,
        rolloverTrigger: "idle_boundary",
      });
      assert.equal(midTurn.action, "none");
      assert.equal(memory.getBotSession()?.pending_rollover, "idle_boundary");
    } finally {
      tmp.cleanup();
    }
  });

  it("model_switch rolls over at a boundary", async () => {
    const tmp = createTempMemory({ workspaceId: "ws-a" });
    try {
      const memory = tmp.memory;
      memory.ensureBotSession({ sessionId: "sess-1" });
      const decision = await memory.createSteward().decide({
        contextTokens: 10,
        rolloverTrigger: "model_switch",
      });
      assert.equal(decision.action, "switch");
      assert.match(decision.reason, /^model_switch:/);
    } finally {
      tmp.cleanup();
    }
  });

  it("advancePart records the new part base_tokens", () => {
    const tmp = createTempMemory({ workspaceId: "ws-a" });
    try {
      const memory = tmp.memory;
      memory.ensureBotSession({ sessionId: "sess-1" });
      const result = memory.advanceBotSessionPart({ reason: "manual", handoff: "pack", baseTokens: 1234 });
      assert.equal(result.session.part, 2);
      assert.equal(result.session.base_tokens, 1234);
      assert.equal(result.closedPart.handoff, "pack");
      assert.ok(result.closedPart.ended_at !== null);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("QA Round 3 P1 #2: expired claimed lease never deadlocks", () => {
  it("ownerless touch resets an expired claimed row to pending/null/null; a live worker then claims + completes", () => {
    const tmp = createTempMemory({ workspaceId: "ws-a" });
    try {
      const memory = tmp.memory;
      memory.ensureBotSession({ sessionId: "sess-1" });
      const t0 = 1_000_000;
      const dead = memory.claimStewardOperation({
        action: "switch",
        reason: "manual",
        ownerToken: "dead-worker",
        leaseMs: 1000,
        now: t0,
      });
      assert.equal(dead.operation.state, "claimed");
      assert.equal(dead.operation.owner_token, "dead-worker");
      const later = t0 + 10 * 60_000; // lease long expired

      // Ownerless sweep/recovery touch: released cleanly, NOT renewed
      // under the dead token (the QA deadlock).
      const swept = memory.claimStewardOperation({ action: "switch", initialState: "pending", now: later });
      assert.equal(swept.granted, false);
      const released = memory.getStewardOperation(dead.operation.operation_id);
      assert.equal(released?.state, "pending");
      assert.equal(released?.owner_token, null);
      assert.equal(released?.lease_expires_at, null);

      // A live worker claims immediately and completes the operation.
      const live = memory.claimStewardOperation({
        action: "switch",
        ownerToken: "live-worker",
        leaseMs: 60_000,
        now: later + 1,
      });
      assert.equal(live.granted, true);
      assert.equal(live.operation.owner_token, "live-worker");
      memory.markStewardOperationExecuted(live.operation.operation_id, later + 2);
      const completed = memory.completeStewardOperation(live.operation.operation_id, later + 3);
      assert.equal(completed.state, "completed");
    } finally {
      tmp.cleanup();
    }
  });

  it("ownerless resume by operationId also releases instead of renewing; executed rows keep their marker", () => {
    const tmp = createTempMemory({ workspaceId: "ws-a" });
    try {
      const memory = tmp.memory;
      memory.ensureBotSession({ sessionId: "sess-1" });
      const t0 = 2_000_000;
      const claimed = memory.claimStewardOperation({
        action: "switch",
        ownerToken: "dead-worker",
        leaseMs: 1000,
        now: t0,
      });
      memory.markStewardOperationExecuted(claimed.operation.operation_id, t0 + 1);
      const later = t0 + 10 * 60_000;
      const touched = memory.claimStewardOperation({
        action: "switch",
        operationId: claimed.operation.operation_id,
        now: later,
      });
      assert.equal(touched.granted, false, "ownerless resume never owns");
      assert.equal(touched.operation.state, "executed", "executed marker preserved (no re-execution)");
      assert.equal(touched.operation.lease_expires_at, null, "dead lease dropped, not renewed");

      const takeover = memory.claimStewardOperation({
        action: "switch",
        operationId: claimed.operation.operation_id,
        ownerToken: "live-worker",
        leaseMs: 60_000,
        now: later + 1,
      });
      assert.equal(takeover.granted, true);
      assert.equal(takeover.operation.state, "executed");
      assert.equal(takeover.operation.owner_token, "live-worker");
    } finally {
      tmp.cleanup();
    }
  });
});
