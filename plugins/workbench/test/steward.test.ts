import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HandoffInput } from "../../../packages/memory-core/src/index.ts";
import { WorkbenchServer } from "../server.ts";
import { BotWorker } from "../worker.ts";
import {
  FakeConversation,
  FakeToolRegistry,
  createTempWorkbench,
  openSeedMemory,
  writeBotFile,
  type TempWorkbench,
} from "./helpers.ts";

const TRANSCRIPT = [
  { role: "system", content: "You are Planner." },
  { role: "user", content: "继续做端口镜像方案" },
];

function snapshotOf(request: Array<{ content: string }>): string {
  const found = request.find((message) => message.content.startsWith("<memory-snapshot"));
  assert.ok(found, "request must carry a memory snapshot");
  return found.content;
}

/** Register a Bot, bind its session, and seed one event/episode/cognition. */
async function setupBot(
  tmp: TempWorkbench,
  botId: string,
  workspaceId = "ws-a",
): Promise<{ sessionId: string; eventId: number }> {
  tmp.server.store.registerBot({ botId, name: botId, workspaceId });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  writeBotFile(tmp.dataDir, botId, "conventions.md", "- 方案没经我确认之前，不要派 Agent 去改代码。\n");
  const seed = openSeedMemory(tmp.dataDir, botId, workspaceId);
  const event = seed.append({ actor: "user", kind: "message", content: "先看方案对比：端口镜像验收口径" });
  seed.createEpisode({
    kind: "chat_segment",
    title: "方案讨论",
    summary: "比较两种端口镜像方案",
    startEventId: event.id,
    endEventId: event.id,
  });
  seed.rewriteCognition(`# 认知\n\n- 用户倾向先看方案对比 [#e${event.id}]\n`);
  seed.close();
  return { sessionId: bot.sessionId, eventId: event.id };
}

function makeWorker(
  tmp: TempWorkbench,
  botId: string,
  conversation: FakeConversation,
  eventId: number,
  server: WorkbenchServer = tmp.server,
): BotWorker {
  const handoffInput = (): HandoffInput => ({
    currentGoal: `完成端口镜像方案 [#e${eventId}]`,
    keyDecisions: [{ text: "沿用 SAI 计数器口径", eventId }],
    constraints: ["不要动现有 show 命令的输出格式"],
    openItems: ["等验收结论"],
    nextStep: "exec 回报后重新派验收",
  });
  const worker = new BotWorker({
    botId,
    workspaceId: "ws-a",
    bridge: server,
    conversation,
    tools: new FakeToolRegistry(),
    handoffInput,
  });
  conversation.hooks = worker.hooks();
  return worker;
}

async function botSession(serverBridge: WorkbenchServer, botId: string) {
  const rendered = await serverBridge.renderContext(botId);
  return rendered;
}

describe("steward compact flow (onRunEnd -> beforeCompact -> conversation.compact)", () => {
  it("compacts in place, records an episode, bumps epoch, and refreshes the snapshot", async () => {
    const tmp = createTempWorkbench();
    try {
      const { eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(TRANSCRIPT);
      const worker = makeWorker(tmp, "planner", conversation, eventId);

      const before = await botSession(tmp.server, "planner");
      assert.equal(before.epoch, 1);
      assert.equal(before.part, 1);
      const snapshotBefore = snapshotOf(await conversation.nextRequest());

      // Below the soft line: no action.
      const none = await worker.onRunEnd({ contextTokens: 100, usableTokens: 1000 });
      assert.equal(none.action, "none");
      assert.equal(conversation.compactCalls.length, 0);

      // Past the hard ceiling with work in flight: deterministic compact.
      const decision = await worker.onRunEnd({
        contextTokens: 960,
        usableTokens: 1000,
        hasActiveWork: true,
        tokensAfterCompaction: 300,
      });
      assert.equal(decision.action, "compact");
      assert.equal(conversation.compactCalls.length, 1);
      const instructions = conversation.compactCalls[0] ?? "";
      assert.match(instructions, /Current goal: 完成端口镜像方案/);
      assert.match(instructions, /Open items: 等验收结论/);
      assert.match(instructions, /Next step: exec 回报后重新派验收/);
      assert.equal(instructions, decision.compaction?.instructions);

      const after = await botSession(tmp.server, "planner");
      assert.equal(after.epoch, before.epoch + 1, "compact must increment epoch");
      assert.equal(after.part, 1, "compact stays in the same part");

      const episodes = (await tmp.server.memoryTool("planner", "memory_episodes", {})) as Array<{
        title: string;
      }>;
      assert.ok(episodes.some((episode) => episode.title === "Compaction checkpoint"), "episode must be recorded");

      const snapshotAfter = snapshotOf(await conversation.nextRequest());
      assert.match(snapshotAfter, /<memory-snapshot epoch="2">/);
      assert.notEqual(snapshotAfter, snapshotBefore, "next beforeRequest must refresh epochSnapshot");
      assert.match(snapshotAfter, /Compaction checkpoint/);

      // beforeCompact supplies caller instructions verbatim.
      assert.equal(await worker.beforeCompact({ instructions: "自定义检查点：保持目标" }), "自定义检查点：保持目标");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("steward switch and pending_rollover flow", () => {
  it("server records pending_rollover; worker resets at the idle boundary, never mid-turn from the server", async () => {
    const tmp = createTempWorkbench();
    try {
      const { eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(TRANSCRIPT);
      const worker = makeWorker(tmp, "planner", conversation, eventId);

      const before = await botSession(tmp.server, "planner");
      const pending = tmp.server.requestBotRollover("planner", "manual");
      assert.equal(pending.pending_rollover, "manual");
      assert.equal(conversation.resetCalls.length, 0, "server must never reset directly");

      const decision = await worker.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 });
      assert.equal(decision.action, "switch");
      assert.equal(decision.source, "pending-rollover");
      assert.equal(conversation.resetCalls.length, 1);
      const handoff = conversation.resetCalls[0] ?? "";
      assert.match(handoff, /\[Handoff/);
      assert.match(handoff, /完成端口镜像方案/);
      assert.equal(handoff, decision.handoff);

      const after = await botSession(tmp.server, "planner");
      assert.equal(after.part, before.part + 1, "switch must increment part");
      assert.equal(after.epoch, before.epoch + 1, "switch must increment epoch");

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const session = seed.getBotSession();
      assert.ok(session);
      assert.equal(session.pending_rollover, null, "pending_rollover must be cleared");
      const parts = seed.listParts();
      seed.close();
      const closed = parts.find((part) => part.part === 1);
      assert.ok(closed?.ended_at != null && closed.handoff?.includes("[Handoff"), "closed part must carry the handoff");

      // Transcript continuity: original messages remain, handoff appended,
      // and the new active context opens with the Handoff Pack.
      assert.deepEqual(conversation.transcript.slice(0, TRANSCRIPT.length), TRANSCRIPT);
      assert.equal(conversation.transcript.at(-1)?.content, handoff);
      assert.equal(conversation.active[0]?.content, handoff);

      const request = await conversation.nextRequest();
      assert.match(snapshotOf(request), /<memory-snapshot epoch="2">/);
      assert.ok(request.some((message) => message.content === handoff), "new context opens with the Handoff Pack");

      const episodes = (await tmp.server.memoryTool("planner", "memory_episodes", {})) as Array<{ title: string }>;
      assert.ok(episodes.some((episode) => episode.title === "Part rollover"));
    } finally {
      tmp.cleanup();
    }
  });

  it("defers a manual switch requested mid-turn to the turn boundary", async () => {
    const tmp = createTempWorkbench();
    try {
      const { eventId } = await setupBot(tmp, "reviewer");
      const conversation = new FakeConversation(TRANSCRIPT);
      const worker = makeWorker(tmp, "reviewer", conversation, eventId);

      const midTurn = await tmp.server.evaluateSteward("reviewer", {
        contextTokens: 100,
        usableTokens: 1000,
        turnInProgress: true,
        userRequestedSwitch: true,
        botId: "reviewer",
      });
      assert.equal(midTurn.action, "none");
      assert.equal(midTurn.source, "pending-rollover");
      assert.equal(conversation.resetCalls.length, 0, "never reset mid-turn");

      const atBoundary = await worker.onRunEnd({ contextTokens: 100, usableTokens: 1000 });
      assert.equal(atBoundary.action, "switch");
      assert.equal(conversation.resetCalls.length, 1);

      const session = (await botSession(tmp.server, "reviewer"));
      assert.equal(session.part, 2);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("server idle fallback sweep", () => {
  it("catches a missed onRunEnd: switch is recorded pending, worker executes it", async () => {
    const tmp = createTempWorkbench();
    try {
      const { eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(TRANSCRIPT);
      const worker = makeWorker(tmp, "planner", conversation, eventId);

      const results = await tmp.server.sweepIdleBotSessions({
        idleBotIds: ["planner"],
        metrics: {
          planner: { contextTokens: 960, usableTokens: 1000, completed: true, botId: "planner" },
        },
      });
      assert.equal(results.length, 1);
      assert.equal(results[0]?.action, "switch");
      assert.equal(results[0]?.pendingRollover, true);
      assert.equal(conversation.resetCalls.length, 0, "sweep must not reset; the worker does");

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      assert.ok(seed.getBotSession()?.pending_rollover != null, "sweep must persist pending_rollover");
      seed.close();

      const decision = await worker.runIdleBoundary({ contextTokens: 960, usableTokens: 1000 });
      assert.equal(decision.action, "switch");
      assert.equal(conversation.resetCalls.length, 1);

      const after = await botSession(tmp.server, "planner");
      assert.equal(after.part, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("catches a missed compact and leaves it executable by the worker", async () => {
    const tmp = createTempWorkbench();
    try {
      const { eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(TRANSCRIPT);
      const worker = makeWorker(tmp, "planner", conversation, eventId);

      const results = await tmp.server.sweepIdleBotSessions({
        idleBotIds: ["planner"],
        metrics: {
          planner: {
            contextTokens: 960,
            usableTokens: 1000,
            hasActiveWork: true,
            botId: "planner",
            currentGoal: "完成端口镜像方案",
            openItems: ["等验收结论"],
          },
        },
      });
      assert.equal(results[0]?.action, "compact");
      assert.equal(results[0]?.pendingRollover, false);
      const decision = results[0]?.decision;
      assert.ok(decision);

      await worker.executeDecision(decision);
      assert.equal(conversation.compactCalls.length, 1);
      const after = await botSession(tmp.server, "planner");
      assert.equal(after.epoch, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("recovers a persisted pending_rollover across a server restart", async () => {
    const tmp = createTempWorkbench();
    try {
      const { eventId } = await setupBot(tmp, "planner");
      tmp.server.requestBotRollover("planner", "manual");
      tmp.server.close();

      const restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      try {
        await restarted.startupRecovery;
        const results = await restarted.sweepIdleBotSessions({ idleBotIds: ["planner"] });
        assert.equal(results[0]?.action, "switch");
        assert.equal(results[0]?.pendingRollover, true, "sweep must catch the persisted pending_rollover");
        assert.ok(results[0]?.decision.handoff?.includes("[Handoff"));

        const conversation = new FakeConversation(TRANSCRIPT);
        const worker = makeWorker(tmp, "planner", conversation, eventId, restarted);
        const decision = await worker.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 });
        assert.equal(decision.action, "switch");
        assert.equal(conversation.resetCalls.length, 1);

        const after = await botSession(restarted, "planner");
        assert.equal(after.part, 2);
        assert.equal(after.epoch, 2);
      } finally {
        restarted.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});
