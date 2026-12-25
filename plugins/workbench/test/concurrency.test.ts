import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HandoffInput } from "../../../packages/memory-core/src/index.ts";
import type { WorkbenchBridge } from "../contract.ts";
import type { HookApi, Message, RunEndApi } from "../host.ts";
import { BotWorker } from "../worker.ts";
import {
  FakeConversation,
  FakeHarness,
  createTempWorkbench,
  openSeedMemory,
  writeBotFile,
  type TempWorkbench,
} from "./helpers.ts";

const TRANSCRIPT: Message[] = [
  { role: "system", content: "You are Planner.", timestamp: 1 },
  { role: "user", content: "继续做端口镜像方案", timestamp: 2 },
];

async function setupBot(tmp: TempWorkbench, botId = "planner") {
  tmp.server.store.registerBot({ botId, name: botId, workspaceId: "ws-a" });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  writeBotFile(tmp.dataDir, botId, "conventions.md", "- 方案没经我确认之前，不要派 Agent 去改代码。\n");
  const seed = openSeedMemory(tmp.dataDir, botId, "ws-a");
  const event = seed.append({ actor: "user", kind: "message", content: "先看方案对比：端口镜像验收口径" });
  seed.rewriteCognition(`# 认知\n\n- 用户倾向先看方案对比 [#e${event.id}]\n`);
  seed.close();
  return { sessionId: bot.sessionId, eventId: event.id };
}

function handoffFor(eventId: number): () => HandoffInput {
  return () => ({
    currentGoal: `完成端口镜像方案 [#e${eventId}]`,
    openItems: ["等验收结论"],
    nextStep: "exec 回报后重新派验收",
  });
}

function apiFor(sessionId: string): HookApi & RunEndApi {
  return { conversationId: sessionId, now: () => 0 };
}

describe("per-Bot serialization and idempotent completion (QA MF4)", () => {
  it("concurrent duplicate onRunEnd calls compact only once", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = new BotWorker({
        sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(conversation),
        handoffInput: handoffFor(eventId),
        getContextTokens: () => 960,
        stewardSignals: () => ({ usableTokens: 1000, hasActiveWork: true, tokensAfterCompaction: 300 }),
      });
      const gen = worker.extension().hooks?.find((entry) => entry.task === "pi.generation")?.handlers as {
        onRunEnd: (end: never, api: RunEndApi, context: object) => void;
      };
      const end = { kind: "answered", taskId: "run-dup" } as never;
      gen.onRunEnd(end, apiFor(sessionId), {});
      gen.onRunEnd(end, apiFor(sessionId), {});
      const idle = worker.runIdleBoundary({
        contextTokens: 960,
        usableTokens: 1000,
        hasActiveWork: true,
        tokensAfterCompaction: 300,
      });
      await worker.whenIdle();
      await idle;
      assert.equal(conversation.compactCalls.length, 1, "duplicate onRunEnd must compact exactly once");
      const session = await tmp.server.botSession(sessionId);
      assert.equal(session.epoch, 2, "epoch increments once");
      assert.equal(session.compactions, 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("concurrent onRunEnd + idle boundary execute a pending rollover only once", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = new BotWorker({
        sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(conversation),
        handoffInput: handoffFor(eventId),
        getContextTokens: () => 10,
      });
      tmp.server.requestBotRollover("planner", "manual");
      const gen = worker.extension().hooks?.find((entry) => entry.task === "pi.generation")?.handlers as {
        onRunEnd: (end: never, api: RunEndApi, context: object) => void;
      };
      gen.onRunEnd({ kind: "answered", taskId: "run-1" } as never, apiFor(sessionId), {});
      await Promise.all([
        worker.whenIdle(),
        worker.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 }),
      ]);
      assert.equal(conversation.resetCalls.length, 1, "rollover must execute exactly once");
      const session = await tmp.server.botSession(sessionId);
      assert.equal(session.part, 2, "part increments once");
      assert.equal(session.epoch, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("two workers for one session: server claim grants execution to only one", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp);
      const conversationA = new FakeConversation(sessionId, TRANSCRIPT);
      const conversationB = new FakeConversation(sessionId, TRANSCRIPT);
      const workerA = new BotWorker({
        sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(conversationA),
        handoffInput: handoffFor(eventId),
      });
      const workerB = new BotWorker({
        sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(conversationB),
        handoffInput: handoffFor(eventId),
      });
      tmp.server.requestBotRollover("planner", "manual");
      await Promise.all([
        workerA.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 }),
        workerB.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 }),
      ]);
      const resets = conversationA.resetCalls.length + conversationB.resetCalls.length;
      assert.equal(resets, 1, "exactly one worker may reset the shared session");
      const session = await tmp.server.botSession(sessionId);
      assert.equal(session.part, 2);
      assert.equal(session.pending_rollover, null);
    } finally {
      tmp.cleanup();
    }
  });

  it("reset succeeds but completeRollover fails once: retry completes without a second reset", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const server = tmp.server;
      let failFirstComplete = true;
      const flakyBridge: WorkbenchBridge = {
        resolveBot: (id) => server.resolveBot(id),
        botSession: (id) => server.botSession(id),
        renderContext: (id) => server.renderContext(id),
        memoryTool: (id, tool, input) => server.memoryTool(id, tool, input),
        evaluateSteward: (id, input) => server.evaluateSteward(id, input),
        claimStewardOperation: (id, input) => server.claimStewardOperation(id, input),
        markStewardOperationExecuted: (id, input) => server.markStewardOperationExecuted(id, input),
        releaseStewardOperation: (id, input) => server.releaseStewardOperation(id, input),
        completeCompaction: (id, input) => server.completeCompaction(id, input),
        completeRollover: async (id, input) => {
          if (failFirstComplete) {
            failFirstComplete = false;
            throw new Error("bridge down during completeRollover");
          }
          return server.completeRollover(id, input);
        },
      };
      const worker = new BotWorker({
        sessionId,
        bridge: flakyBridge,
        harness: new FakeHarness(conversation),
        handoffInput: handoffFor(eventId),
      });
      server.requestBotRollover("planner", "manual");
      const decision = await flakyBridge.evaluateSteward(sessionId, {
        contextTokens: 10,
        usableTokens: 1000,
        currentGoal: `完成端口镜像方案 [#e${eventId}]`,
      });
      assert.equal(decision.action, "switch");

      await assert.rejects(() => worker.executeDecision(decision), /bridge down/);
      assert.equal(conversation.resetCalls.length, 1, "first attempt resets locally once");
      assert.equal((await server.botSession(sessionId)).part, 1, "completion not yet recorded");

      const session = await worker.executeDecision(decision);
      assert.equal(conversation.resetCalls.length, 1, "retry must NOT call reset again");
      assert.equal(session?.part, 2);
      assert.equal((await server.botSession(sessionId)).pending_rollover, null);
    } finally {
      tmp.cleanup();
    }
  });

  it("duplicate completeRollover calls are idempotent (no double bump, no duplicate episode)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const claim = await tmp.server.claimStewardOperation(sessionId, { action: "switch", reason: "manual" });
      assert.equal(claim.granted, true);
      const decision = await tmp.server.evaluateSteward(sessionId, {
        contextTokens: 10,
        usableTokens: 1000,
        currentGoal: "完成端口镜像方案",
      });
      assert.equal(decision.action, "switch");

      const first = await tmp.server.completeRollover(sessionId, { operationId: claim.operationId, decision });
      assert.equal(first.part, 2);
      assert.equal(first.epoch, 2);
      const second = await tmp.server.completeRollover(sessionId, { operationId: claim.operationId, decision });
      assert.equal(second.part, 2, "duplicate completion must not bump part again");
      assert.equal(second.epoch, 2, "duplicate completion must not bump epoch again");

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const rollovers = seed.listEpisodes({ botId: "planner", limit: 50 }).filter((e) => e.title === "Part rollover");
      seed.close();
      assert.equal(rollovers.length, 1, "duplicate completion must not write a second episode");
    } finally {
      tmp.cleanup();
    }
  });

  it("duplicate completeCompaction calls are idempotent (no double bump, no duplicate episode)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const claim = await tmp.server.claimStewardOperation(sessionId, { action: "compact", reason: "hard ceiling" });
      assert.equal(claim.granted, true);
      const decision = await tmp.server.evaluateSteward(sessionId, {
        contextTokens: 960,
        usableTokens: 1000,
        hasActiveWork: true,
        currentGoal: "完成端口镜像方案",
      });
      assert.equal(decision.action, "compact");

      const first = await tmp.server.completeCompaction(sessionId, {
        operationId: claim.operationId,
        decision,
        tokensAfter: 300,
      });
      assert.equal(first.epoch, 2);
      assert.equal(first.compactions, 1);
      const second = await tmp.server.completeCompaction(sessionId, {
        operationId: claim.operationId,
        decision,
        tokensAfter: 300,
      });
      assert.equal(second.epoch, 2, "duplicate completion must not bump epoch again");
      assert.equal(second.compactions, 1);

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const checkpoints = seed
        .listEpisodes({ botId: "planner", limit: 50 })
        .filter((e) => e.title === "Compaction checkpoint");
      seed.close();
      assert.equal(checkpoints.length, 1, "duplicate completion must not write a second episode");
    } finally {
      tmp.cleanup();
    }
  });

  it("worker restart takeover: reset done + executed persisted, lease expires, new worker completes without a second reset", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const server = tmp.server;
      let failFirstComplete = true;
      let claimedOperationId: string | null = null;
      const flakyBridge: WorkbenchBridge = {
        resolveBot: (id) => server.resolveBot(id),
        botSession: (id) => server.botSession(id),
        renderContext: (id) => server.renderContext(id),
        memoryTool: (id, tool, input) => server.memoryTool(id, tool, input),
        evaluateSteward: (id, input) => server.evaluateSteward(id, input),
        claimStewardOperation: async (id, input) => {
          const claim = await server.claimStewardOperation(id, input);
          claimedOperationId = claim.operationId;
          return claim;
        },
        markStewardOperationExecuted: (id, input) => server.markStewardOperationExecuted(id, input),
        releaseStewardOperation: (id, input) => server.releaseStewardOperation(id, input),
        completeCompaction: (id, input) => server.completeCompaction(id, input),
        completeRollover: async (id, input) => {
          if (failFirstComplete) {
            failFirstComplete = false;
            throw new Error("bridge down during completeRollover");
          }
          return server.completeRollover(id, input);
        },
      };
      const worker1 = new BotWorker({
        sessionId,
        bridge: flakyBridge,
        harness: new FakeHarness(conversation),
        handoffInput: handoffFor(eventId),
        ownerToken: "worker-1",
        operationLeaseMs: 30,
      });
      server.requestBotRollover("planner", "manual");
      const decision = await flakyBridge.evaluateSteward(sessionId, {
        contextTokens: 10,
        usableTokens: 1000,
        currentGoal: `完成端口镜像方案 [#e${eventId}]`,
      });
      assert.equal(decision.action, "switch");

      await assert.rejects(() => worker1.executeDecision(decision), /bridge down/);
      assert.equal(conversation.resetCalls.length, 1, "first worker resets locally once");
      assert.ok(claimedOperationId);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const executedRow = seed.getStewardOperation(claimedOperationId);
      seed.close();
      assert.equal(executedRow?.state, "executed", "executed marker must persist before completion");
      assert.ok(executedRow?.executed_at != null);
      assert.equal((await server.botSession(sessionId)).part, 1, "part stuck at 1 until takeover completes");

      // Worker restart: fresh instance, empty memory, different owner token.
      // Wait out the 30ms lease, then take over.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const worker2 = new BotWorker({
        sessionId,
        bridge: flakyBridge,
        harness: new FakeHarness(conversation),
        handoffInput: handoffFor(eventId),
        ownerToken: "worker-2",
        operationLeaseMs: 30,
      });
      const session = await worker2.executeDecision(decision);
      assert.equal(conversation.resetCalls.length, 1, "restarted worker must NOT call reset again");
      assert.equal(session?.part, 2, "takeover completes the rollover: part 1 -> 2");
      const after = await server.botSession(sessionId);
      assert.equal(after.part, 2);
      assert.equal(after.pending_rollover, null, "pending_rollover clears after takeover completion");
    } finally {
      tmp.cleanup();
    }
  });

  it("non-completed compaction task (failed/aborted) releases the claim and never advances epoch", async () => {
    for (const status of ["failed", "aborted"] as const) {
      const tmp = createTempWorkbench();
      try {
        const { sessionId, eventId } = await setupBot(tmp);
        const conversation = new FakeConversation(sessionId, TRANSCRIPT);
        const harness = new FakeHarness(conversation);
        harness.settledStatus = status;
        const worker = new BotWorker({
          sessionId,
          bridge: tmp.server,
          harness,
          handoffInput: handoffFor(eventId),
        });
        const metrics = {
          contextTokens: 960,
          usableTokens: 1000,
          hasActiveWork: true,
          tokensAfterCompaction: 300,
        };
        await assert.rejects(() => worker.runIdleBoundary(metrics), /did not complete/);
        assert.equal(conversation.compactCalls.length, 1, "compaction was attempted");
        const after = await tmp.server.botSession(sessionId);
        assert.equal(after.epoch, 1, `${status} compaction must not advance epoch`);
        assert.equal(after.compactions, 0);
        assert.equal(after.pending_compaction, null, "failed claim is released (pending intent cleared)");

        const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
        const checkpoints = seed
          .listEpisodes({ botId: "planner", limit: 50 })
          .filter((e) => e.title === "Compaction checkpoint");
        seed.close();
        assert.equal(checkpoints.length, 0, "no checkpoint episode for a failed compaction");

        // Retry can run afresh once the host settles completed.
        harness.settledStatus = "completed";
        const decision = await worker.runIdleBoundary(metrics);
        assert.equal(decision?.action, "compact");
        assert.equal((await tmp.server.botSession(sessionId)).epoch, 2, "retry after release compacts normally");
      } finally {
        tmp.cleanup();
      }
    }
  });
});
