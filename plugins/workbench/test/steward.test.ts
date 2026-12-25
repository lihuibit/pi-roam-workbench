import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HandoffInput } from "../../../packages/memory-core/src/index.ts";
import type { CompactionHooks, HookApi, Message, RunEndApi } from "../host.ts";
import { WorkbenchServer } from "../server.ts";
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

function apiFor(sessionId: string): HookApi & RunEndApi {
  return { conversationId: sessionId, now: () => 0 };
}

function compactionHook(worker: BotWorker): CompactionHooks {
  const found = worker.extension().hooks?.find((entry) => entry.task === "pi.compaction")?.handlers;
  assert.ok(found);
  return found as CompactionHooks;
}

async function nextRequest(worker: BotWorker, conversation: FakeConversation, sessionId: string) {
  const gen = worker.extension().hooks?.find((entry) => entry.task === "pi.generation")?.handlers as {
    beforeRequest: (
      request: { messages: readonly Message[] },
      api: HookApi,
      context: object,
    ) => Promise<{ messages: readonly Message[] } | undefined>;
  };
  const result = await gen.beforeRequest({ messages: conversation.active }, apiFor(sessionId), {});
  assert.ok(result);
  return result.messages;
}

function snapshotText(request: readonly Message[]): string {
  const found = request.find(
    (message) => typeof message.content === "string" && message.content.startsWith("<memory-snapshot"),
  );
  assert.ok(found, "request must carry a memory snapshot");
  return String(found.content);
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
  sessionId: string,
  conversation: FakeConversation,
  eventId: number,
  bridge: BotWorkerOptionsBridge = tmp.server,
  extra: Partial<ConstructorParameters<typeof BotWorker>[0]> = {},
): BotWorker {
  const handoffInput = (): HandoffInput => ({
    currentGoal: `完成端口镜像方案 [#e${eventId}]`,
    keyDecisions: [{ text: "沿用 SAI 计数器口径", eventId }],
    constraints: ["不要动现有 show 命令的输出格式"],
    openItems: ["等验收结论"],
    nextStep: "exec 回报后重新派验收",
  });
  return new BotWorker({ sessionId, bridge, harness: new FakeHarness(conversation), handoffInput, ...extra });
}

type BotWorkerOptionsBridge = ConstructorParameters<typeof BotWorker>[0]["bridge"];

async function sleep(ms: number): Promise<void> {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`waitFor timed out after ${timeoutMs}ms`);
}

describe("steward compact flow (boundary -> beforeCompact -> conversation.compact + waitForTask)", () => {
  it("compacts in place, records an episode, bumps epoch, and refreshes the snapshot", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const harness = new FakeHarness(conversation);
      const worker = new BotWorker({
        sessionId,
        bridge: tmp.server,
        harness,
        handoffInput: () => ({
          currentGoal: `完成端口镜像方案 [#e${eventId}]`,
          openItems: ["等验收结论"],
          nextStep: "exec 回报后重新派验收",
        }),
      });

      const before = await tmp.server.renderContext(sessionId);
      assert.equal(before.epoch, 1);
      assert.equal(before.part, 1);
      const snapshotBefore = snapshotText(await nextRequest(worker, conversation, sessionId));

      const none = await worker.runIdleBoundary({ contextTokens: 100, usableTokens: 1000 });
      assert.equal(none?.action, "none");
      assert.equal(conversation.compactCalls.length, 0);

      // Capture beforeCompact mid-flight: it fires while the worker's own
      // steward compact() is running, and must return the checkpoint summary.
      let compactDecision: { kind: string; summary?: string } | undefined;
      conversation.compactHook = async (instructions) => {
        compactDecision = await compactionHook(worker).beforeCompact(
          { instructions },
          apiFor(sessionId),
          {},
        );
      };

      const decision = await worker.runIdleBoundary({
        contextTokens: 960,
        usableTokens: 1000,
        hasActiveWork: true,
        tokensAfterCompaction: 300,
      });
      assert.equal(decision?.action, "compact");
      assert.equal(conversation.compactCalls.length, 1);
      assert.equal(harness.waitForTaskCalls.length, 1, "compact task must be awaited via waitForTask");
      assert.equal(harness.waitForTaskCalls[0]?.taskId, "task-1");
      const instructions = conversation.compactCalls[0]?.instructions ?? "";
      assert.match(instructions, /Current goal: 完成端口镜像方案/);
      assert.match(instructions, /Open items: 等验收结论/);
      assert.match(instructions, /Next step: exec 回报后重新派验收/);
      assert.equal(instructions, decision?.compaction?.instructions);

      const after = await tmp.server.botSession(sessionId);
      assert.equal(after.epoch, before.epoch + 1, "compact must increment epoch");
      assert.equal(after.part, 1, "compact stays in the same part");
      assert.equal(after.compactions, 1);
      assert.equal(after.pending_compaction, null);

      const episodes = (await tmp.server.memoryTool(sessionId, "memory_episodes", {})) as Array<{
        title: string;
      }>;
      assert.ok(episodes.some((episode) => episode.title === "Compaction checkpoint"), "episode must be recorded");

      const snapshotAfter = snapshotText(await nextRequest(worker, conversation, sessionId));
      assert.match(snapshotAfter, /<memory-snapshot epoch="2">/);
      assert.notEqual(snapshotAfter, snapshotBefore, "next beforeRequest must refresh epochSnapshot");
      assert.match(snapshotAfter, /Compaction checkpoint/);

      // beforeCompact supplied the checkpoint mid-flight for this steward
      // compaction, with the worker's own instructions as the summary.
      assert.deepEqual(compactDecision, { kind: "summary", summary: instructions });
      // Once the steward compaction is done, beforeCompact declines again.
      assert.equal(
        await compactionHook(worker).beforeCompact({ instructions }, apiFor(sessionId), {}),
        undefined,
      );
    } finally {
      tmp.cleanup();
    }
  });
});

describe("steward switch and pending_rollover flow", () => {
  it("server records pending_rollover; worker resets at the idle boundary, never from the server", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation, eventId);

      const before = await tmp.server.botSession(sessionId);
      const pending = tmp.server.requestBotRollover("planner", "manual");
      assert.equal(pending.pending_rollover, "manual");
      assert.equal(conversation.resetCalls.length, 0, "server must never reset directly");

      const decision = await worker.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 });
      assert.equal(decision?.action, "switch");
      assert.equal(decision?.source, "pending-rollover");
      assert.equal(conversation.resetCalls.length, 1);
      const handoff = conversation.resetCalls[0]?.handoff ?? "";
      assert.match(handoff, /\[Handoff/);
      assert.match(handoff, /完成端口镜像方案/);
      assert.equal(handoff, decision?.handoff);

      const after = await tmp.server.botSession(sessionId);
      assert.equal(after.part, before.part + 1, "switch must increment part");
      assert.equal(after.epoch, before.epoch + 1, "switch must increment epoch");

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const parts = seed.listParts();
      seed.close();
      assert.equal(after.pending_rollover, null, "pending_rollover must be cleared");
      const closed = parts.find((part) => part.part === 1);
      assert.ok(closed?.ended_at != null && closed.handoff?.includes("[Handoff"), "closed part must carry the handoff");

      assert.deepEqual(conversation.transcript.slice(0, TRANSCRIPT.length), TRANSCRIPT);
      assert.equal(conversation.transcript.at(-1)?.content, handoff);
      assert.equal(conversation.active[0]?.content, handoff);

      const request = await nextRequest(worker, conversation, sessionId);
      assert.match(snapshotText(request), /<memory-snapshot epoch="2">/);
      assert.ok(request.some((message) => message.content === handoff), "new context opens with the Handoff Pack");

      const episodes = (await tmp.server.memoryTool(sessionId, "memory_episodes", {})) as Array<{ title: string }>;
      assert.ok(episodes.some((episode) => episode.title === "Part rollover"));
    } finally {
      tmp.cleanup();
    }
  });

  it("defers a manual switch requested mid-turn to the turn boundary", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp, "reviewer");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation, eventId);

      const midTurn = await tmp.server.evaluateSteward(sessionId, {
        contextTokens: 100,
        usableTokens: 1000,
        turnInProgress: true,
        userRequestedSwitch: true,
      });
      assert.equal(midTurn.action, "none");
      assert.equal(midTurn.source, "pending-rollover");
      assert.equal(conversation.resetCalls.length, 0, "never reset mid-turn");

      const atBoundary = await worker.runIdleBoundary({ contextTokens: 100, usableTokens: 1000 });
      assert.equal(atBoundary?.action, "switch");
      assert.equal(conversation.resetCalls.length, 1);

      const session = await tmp.server.botSession(sessionId);
      assert.equal(session.part, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("onRunEnd policy: aborted/reset/failed/cut ends skip evaluation; clean answered executes pending", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation, eventId, tmp.server, {
        getContextTokens: () => 960,
      });
      tmp.server.requestBotRollover("planner", "manual");

      const gen = worker.extension().hooks?.find((entry) => entry.task === "pi.generation")?.handlers as {
        onRunEnd: (end: never, api: RunEndApi, context: object) => void;
      };
      for (const [taskId, end] of [
        ["run-aborted", { kind: "unanswered", reason: "aborted", taskId: "run-aborted" }],
        ["run-reset", { kind: "unanswered", reason: "reset", taskId: "run-reset" }],
        ["run-failed", { kind: "unanswered", reason: "model_error", taskId: "run-failed" }],
        ["run-cut", { kind: "answered", taskId: "run-cut", cut: "aborted" }],
      ] as const) {
        void taskId;
        gen.onRunEnd(end as never, apiFor(sessionId), {});
      }
      await worker.whenIdle();
      assert.equal(conversation.compactCalls.length, 0, "skipped ends must not compact");
      assert.equal(conversation.resetCalls.length, 0, "skipped ends must not execute pending rollover");
      assert.ok((await tmp.server.botSession(sessionId)).pending_rollover != null, "pending must survive skipped ends");

      gen.onRunEnd({ kind: "answered", taskId: "run-clean" } as never, apiFor(sessionId), {});
      await worker.whenIdle();
      assert.equal(conversation.resetCalls.length, 1, "clean answered end executes the pending rollover");
      assert.equal((await tmp.server.botSession(sessionId)).part, 2);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("server idle fallback sweep", () => {
  it("catches a missed onRunEnd switch: recorded pending, worker executes it", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation, eventId);

      const results = await tmp.server.sweepIdleBotSessions({
        idleBotIds: ["planner"],
        metrics: {
          planner: { contextTokens: 960, usableTokens: 1000, completed: true },
        },
      });
      assert.equal(results.length, 1);
      assert.equal(results[0]?.action, "switch");
      assert.equal(results[0]?.pendingRollover, true);
      assert.equal(results[0]?.contextTokens, 960);
      assert.equal(conversation.resetCalls.length, 0, "sweep must not reset; the worker does");

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      assert.ok(seed.getBotSession()?.pending_rollover != null, "sweep must persist pending_rollover");
      seed.close();

      const decision = await worker.runIdleBoundary({ contextTokens: 960, usableTokens: 1000 });
      assert.equal(decision?.action, "switch");
      assert.equal(conversation.resetCalls.length, 1);
      assert.equal((await tmp.server.botSession(sessionId)).part, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("persists pending compact intent symmetrically; worker picks it up at the boundary", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation, eventId);

      const results = await tmp.server.sweepIdleBotSessions({
        idleBotIds: ["planner"],
        metrics: {
          planner: {
            contextTokens: 960,
            usableTokens: 1000,
            hasActiveWork: true,
            currentGoal: "完成端口镜像方案",
            openItems: ["等验收结论"],
          },
        },
      });
      assert.equal(results[0]?.action, "compact");
      assert.equal(results[0]?.pendingCompaction, true);
      assert.equal(conversation.compactCalls.length, 0, "sweep must not compact; the worker does");

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const pendingRaw = seed.getBotSession()?.pending_compaction;
      assert.ok(pendingRaw != null, "pending_compaction must be persisted");
      const pending = JSON.parse(pendingRaw) as { operationId: string };
      assert.ok(seed.getStewardOperation(pending.operationId)?.state === "pending");
      seed.close();

      const decision = await worker.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 });
      assert.equal(decision?.action, "compact");
      assert.equal(decision?.source, "pending-compaction");
      assert.equal(conversation.compactCalls.length, 1);
      const after = await tmp.server.botSession(sessionId);
      assert.equal(after.epoch, 2);
      assert.equal(after.pending_compaction, null);
    } finally {
      tmp.cleanup();
    }
  });

  it("uses host usage when metrics are absent; unavailable usage skips instead of judging at zero", async () => {
    const unavailable = createTempWorkbench({ contextUsage: async () => undefined });
    try {
      await setupBot(unavailable, "planner");
      const results = await unavailable.server.sweepIdleBotSessions({ idleBotIds: ["planner"] });
      assert.equal(results[0]?.action, "none");
      assert.equal(results[0]?.contextTokens, null);
      assert.equal(results[0]?.decision, null);
      assert.match(results[0]?.reason ?? "", /unavailable/);
      const session = await unavailable.server.botSession("sess-1");
      assert.equal(session.epoch, 1);
      assert.equal(session.pending_rollover, null);
    } finally {
      unavailable.cleanup();
    }

    const withUsage = createTempWorkbench({ contextUsage: async () => 110_000 });
    try {
      await setupBot(withUsage, "planner");
      const results = await withUsage.server.sweepIdleBotSessions({ idleBotIds: ["planner"] });
      assert.equal(results[0]?.contextTokens, 110_000);
      assert.equal(results[0]?.action, "switch", "usage over the hard line at a boundary rolls over");
      assert.equal(results[0]?.pendingRollover, true);
    } finally {
      withUsage.cleanup();
    }
  });

  it("timer sweep wakes the worker through onBotIdle; stop and dispose halt it", async () => {
    let workerRef: BotWorker | null = null;
    const wakeCalls: string[] = [];
    const tmp = createTempWorkbench({
      contextUsage: async () => 960,
      listIdleBots: async () => ["planner"],
      onBotIdle: async (botId) => {
        wakeCalls.push(botId);
        await workerRef?.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 });
      },
    });
    try {
      const { sessionId, eventId } = await setupBot(tmp, "planner");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      workerRef = makeWorker(tmp, sessionId, conversation, eventId);
      tmp.server.requestBotRollover("planner", "manual");

      tmp.server.startIdleSweep(5);
      await waitFor(() => wakeCalls.length >= 1 && conversation.resetCalls.length === 1);
      assert.equal((await tmp.server.botSession(sessionId)).part, 2);

      tmp.server.stopIdleSweep();
      const afterStop = wakeCalls.length;
      await sleep(40);
      assert.equal(wakeCalls.length, afterStop, "stopped sweep must not wake again");

      tmp.server.startIdleSweep(5);
      tmp.server.dispose();
      await sleep(40);
      assert.equal(wakeCalls.length, afterStop, "disposed sweep must not wake again");
    } finally {
      workerRef = null;
      tmp.cleanup();
    }
  });

  it("recovers a persisted pending_rollover across a server restart", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp, "planner");
      tmp.server.requestBotRollover("planner", "manual");
      tmp.server.close();

      const restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      try {
        await restarted.startupRecovery;
        const results = await restarted.sweepIdleBotSessions({ idleBotIds: ["planner"] });
        assert.equal(results[0]?.action, "switch");
        assert.equal(results[0]?.pendingRollover, true, "sweep must catch the persisted pending_rollover");
        assert.ok(results[0]?.decision?.handoff?.includes("[Handoff"));

        const conversation = new FakeConversation(sessionId, TRANSCRIPT);
        const worker = makeWorker(tmp, sessionId, conversation, eventId, restarted);
        const decision = await worker.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 });
        assert.equal(decision?.action, "switch");
        assert.equal(conversation.resetCalls.length, 1);

        const after = await restarted.botSession(sessionId);
        assert.equal(after.part, 2);
        assert.equal(after.epoch, 2);
      } finally {
        restarted.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("recovers a persisted pending_compaction across a server restart", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, eventId } = await setupBot(tmp, "planner");
      const swept = await tmp.server.sweepIdleBotSessions({
        idleBotIds: ["planner"],
        metrics: {
          planner: { contextTokens: 960, usableTokens: 1000, hasActiveWork: true, currentGoal: "完成端口镜像方案" },
        },
      });
      assert.equal(swept[0]?.pendingCompaction, true);
      tmp.server.close();

      const restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      try {
        await restarted.startupRecovery;
        const conversation = new FakeConversation(sessionId, TRANSCRIPT);
        const worker = makeWorker(tmp, sessionId, conversation, eventId, restarted);
        const decision = await worker.runIdleBoundary({ contextTokens: 10, usableTokens: 1000 });
        assert.equal(decision?.action, "compact");
        assert.equal(decision?.source, "pending-compaction");
        assert.equal(conversation.compactCalls.length, 1);
        assert.equal((await restarted.botSession(sessionId)).epoch, 2);
      } finally {
        restarted.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("startIdleSweep requires an explicit idle-bot source (never defaults to all bound Bots)", async () => {
    const tmp = createTempWorkbench({ contextUsage: async () => 10 });
    try {
      assert.throws(() => tmp.server.startIdleSweep(5), /explicit idle-bot source/);
      // An explicit source argument satisfies the requirement.
      tmp.server.startIdleSweep(5, async () => ({ idleBotIds: [] }));
      tmp.server.stopIdleSweep();
    } finally {
      tmp.cleanup();
    }
  });

  it("timer sweep deduplicates onBotIdle notifications for the same pending operation", async () => {
    const wakeCalls: string[] = [];
    const tmp = createTempWorkbench({
      contextUsage: async () => 10,
      listIdleBots: async () => ["planner"],
      onBotIdle: async (botId) => {
        wakeCalls.push(botId);
      },
    });
    try {
      await setupBot(tmp, "planner");
      tmp.server.requestBotRollover("planner", "manual");
      tmp.server.startIdleSweep(5);
      await sleep(60);
      tmp.server.stopIdleSweep();
      assert.deepEqual(wakeCalls, ["planner"], "repeated ticks must not spam onBotIdle for the same pending operation");
    } finally {
      tmp.cleanup();
    }
  });
});
