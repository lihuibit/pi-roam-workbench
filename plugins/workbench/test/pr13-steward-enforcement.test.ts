import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { estimateTokens } from "../../../packages/memory-core/src/index.ts";
import { rolloverNoticeText } from "../app-ui.ts";
import { HarnessPlugins, SessionHarness, type HookApi, type Message, type RunEndApi } from "../host.ts";
import { isChordContext, piRoamPeer, resolveBridgeContext } from "../contract.ts";
import { messages } from "../messages.ts";
import { botHeaderModel } from "../ui.ts";
import { BotSessionObject, BotWorker, estimateContextTokens, requestContinuesToolLoop, setupWorkerFacet } from "../worker.ts";
import {
  FakeConversation,
  FakeFacetHost,
  FakeFacetSelf,
  FakeHarness,
  createTempWorkbench,
  extensionTool,
  openSeedMemory,
  writeBotFile,
  type TempWorkbench,
} from "./helpers.ts";

const TRANSCRIPT: Message[] = [
  { role: "system", content: "You are Planner.", timestamp: 1 },
  { role: "user", content: "继续做端口镜像方案", timestamp: 2 },
];

const GLOBAL_RULE = "GLOBAL-RULE-XYZ 全局约定原文";
const WS_RULE = "WS-A-RULE 工作区约定原文";
const WS_COGNITION = "WS-A-COGNITION 工作区认知原文";
const BOT_RULE = "BOT-PRIVATE-RULE 本 Bot 私有约定原文";
const OTHER_WS_SECRET = "WS-B-SECRET 其他工作区秘密";
const OTHER_BOT_SECRET = "OTHER-BOT-SECRET 其他 Bot 私有约定";

function writeLayerFile(dataDir: string, rel: string, content: string): void {
  const path = join(dataDir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

/** Register + bind a Bot and seed the given convention/cognition files. */
async function setupBot(
  tmp: TempWorkbench,
  botId = "planner",
): Promise<{ sessionId: string; eventId: number }> {
  tmp.server.store.registerBot({ botId, name: botId, workspaceId: "ws-a", mainModel: "main-model" });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  writeLayerFile(tmp.dataDir, "global/conventions.md", `- ${GLOBAL_RULE}\n`);
  writeLayerFile(tmp.dataDir, "workspaces/ws-a/conventions.md", `- ${WS_RULE}\n`);
  writeLayerFile(tmp.dataDir, "workspaces/ws-a/cognition.md", `# 认知\n\n- ${WS_COGNITION}\n`);
  writeBotFile(tmp.dataDir, botId, "conventions.md", `- ${BOT_RULE}\n`);
  const seed = openSeedMemory(tmp.dataDir, botId, "ws-a");
  const event = seed.append({ actor: "user", kind: "message", content: "先看方案对比：端口镜像验收口径 [#e900]" });
  seed.close();
  return { sessionId: bot.sessionId, eventId: event.id };
}

function makeWorker(
  tmp: TempWorkbench,
  sessionId: string,
  conversation: FakeConversation,
  options: { pendingPollMs?: number } = {},
): BotWorker {
  return new BotWorker({
    sessionId,
    bridge: tmp.server,
    harness: new FakeHarness(conversation),
    // Deterministic by default: tests drive pollPendingRollover()
    // explicitly unless they opt into a real timer.
    pendingPollMs: options.pendingPollMs ?? 0,
  });
}

function generationHook(worker: BotWorker) {
  return worker.extension().hooks?.find((entry) => entry.task === "pi.generation")?.handlers as {
    beforeRequest: (
      request: { messages: readonly Message[] },
      api: HookApi,
      context: object,
    ) => Promise<{ messages: readonly Message[] } | undefined>;
    onRunEnd: (end: unknown, api: RunEndApi, context: object) => void;
  };
}

const TOOL_LOOP: Message[] = [
  { role: "system", content: "sys", timestamp: 1 },
  { role: "user", content: "做端口镜像", timestamp: 2 },
  {
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "git status" } }],
    timestamp: 3,
  },
  {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "bash",
    content: [{ type: "text", text: "ok" }],
    isError: false,
    timestamp: 4,
  },
];

describe("PR-13 manual rollover: full handoff flow", () => {
  it("button request -> worker boundary: verbatim pack, parts row, episode, part/epoch/base advance", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);

      const pending = tmp.server.requestBotRollover("planner", "manual");
      assert.equal(pending.pending_rollover, "manual");
      assert.equal(pending.part, 1);

      await worker.runIdleBoundary({ contextTokens: 10 });

      const session = await tmp.server.botSession(sessionId);
      assert.equal(session.part, 2);
      assert.equal(session.epoch, 2);
      assert.equal(session.pending_rollover, null);
      assert.equal(session.compactions, 0);

      assert.equal(conversation.resetCalls.length, 1);
      const handoff = conversation.resetCalls[0]?.handoff ?? "";
      assert.match(handoff, /^\[Handoff · part 1 · epoch 1\]/);
      for (const heading of [
        "## 当前目标",
        "## 进行中的执行 Agent",
        "## 关键决定",
        "## 用户约束（原话）",
        "## 未完成",
        "## 下一步",
        "## 去哪里查",
      ]) {
        assert.ok(handoff.includes(heading), `handoff missing ${heading}`);
      }
      assert.ok(handoff.includes(GLOBAL_RULE), "global layer verbatim");
      assert.ok(handoff.includes(WS_RULE), "workspace layer verbatim");
      assert.ok(handoff.includes(BOT_RULE), "bot layer verbatim");

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const parts = seed.listParts(10);
        const closed = parts.find((part) => part.part === 1);
        assert.ok(closed?.ended_at !== null, "part 1 closed");
        assert.equal(closed?.handoff, handoff);
        assert.ok(closed?.episode_id != null, "closed part anchors its episode");
        assert.match(closed?.reason ?? "", /Pending rollover|manual/i);
        const episodes = seed.listEpisodes({ botId: "planner", limit: 10 });
        const rolloverEpisode = episodes.find((episode) => episode.id === closed?.episode_id);
        assert.equal(rolloverEpisode?.title, "Part rollover");
        assert.equal(session.base_tokens, estimateTokens(handoff), "new part base = post-reset size");
      } finally {
        seed.close();
      }

      // Snapshot at the new epoch carries the fresh part/epoch.
      const header = await tmp.server.botHeader(sessionId);
      assert.equal(header.part, 2);
      assert.equal(header.epoch, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("beforeCompact checkpoint carries verbatim conventions; epoch+compactions advance", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);
      const decision = await worker.runIdleBoundary({
        contextTokens: 960,
        usableTokens: 1000,
        hasActiveWork: true,
      });
      assert.equal(decision?.action, "compact");
      assert.equal(conversation.compactCalls.length, 1);
      const instructions = conversation.compactCalls[0]?.instructions ?? "";
      assert.ok(instructions.includes("## 用户约束（原话）"));
      assert.ok(instructions.includes(GLOBAL_RULE));
      assert.ok(instructions.includes(WS_RULE));
      assert.ok(instructions.includes(BOT_RULE));
      const session = await tmp.server.botSession(sessionId);
      assert.equal(session.epoch, 2);
      assert.equal(session.compactions, 1);
      assert.equal(session.part, 1, "compaction stays in the same part");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-13 idle sweep triggers", () => {
  it("idle past the threshold records an idle_boundary pending rollover the worker executes", async () => {
    const tmp = createTempWorkbench({ idleRolloverThresholdMs: 1000 });
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.append({
        actor: "user",
        kind: "message",
        content: "三天前的旧消息",
        ts: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      });
      seed.close();

      const results = await tmp.server.sweepIdleBotSessions({
        idleBotIds: ["planner"],
        metrics: { planner: { contextTokens: 10 } },
      });
      assert.equal(results[0]?.action, "switch");
      assert.match(results[0]?.reason ?? "", /^idle_boundary:/);
      assert.equal(results[0]?.pendingRollover, true);
      const pending = await tmp.server.botSession(sessionId);
      assert.match(pending.pending_rollover ?? "", /idle_boundary/);

      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);
      await worker.runIdleBoundary({ contextTokens: 10 });
      assert.equal(conversation.resetCalls.length, 1);
      assert.equal((await tmp.server.botSession(sessionId)).part, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("the production timer wiring sweeps bound Bots without an explicit source", async () => {
    const tmp = createTempWorkbench({ idleSweepIntervalMs: 25, idleRolloverThresholdMs: 1000 });
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.append({
        actor: "user",
        kind: "message",
        content: "旧消息",
        ts: new Date(Date.now() - 60_000).toISOString(),
      });
      seed.close();
      await tmp.server.reportContextUsage(sessionId, { contextTokens: 10 });
      const deadline = Date.now() + 4000;
      let seen: string | null = null;
      while (Date.now() < deadline) {
        seen = (await tmp.server.botSession(sessionId)).pending_rollover;
        if (seen !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.match(seen ?? "", /idle_boundary/, "timer sweep recorded the idle-boundary rollover");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-13 context occupancy", () => {
  it("worker estimate uses the last real usage plus the estimated tail", () => {
    const messages: Message[] = [
      { role: "system", content: "sys", timestamp: 1 },
      { role: "user", content: "hello", timestamp: 2 },
      {
        role: "assistant",
        content: [{ type: "text", text: "answer" }],
        timestamp: 3,
        usage: { totalTokens: 28_000 },
      },
      { role: "user", content: "follow up with a reasonably long question about counters", timestamp: 4 },
    ];
    const estimate = estimateContextTokens(messages);
    assert.ok(estimate >= 28_000 && estimate < 28_200, `estimate ${estimate}`);
    // input/output parts compose the same way when no total is reported.
    const parts: Message[] = [
      { role: "user", content: "hi", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        timestamp: 2,
        usage: { input: 10_000, output: 2_500, cacheRead: 500 },
      },
    ];
    assert.equal(estimateContextTokens(parts), 13_000);
    // No usage anywhere: whole-request estimate, still positive.
    assert.ok(estimateContextTokens(TRANSCRIPT) > 0);
  });

  it("reported usage + window drive header percent and the UI label", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      await tmp.server.reportContextUsage(sessionId, { contextTokens: 28_000, windowTokens: 100_000 });
      const header = await tmp.server.botHeader(sessionId);
      assert.equal(header.contextTokens, 28_000);
      assert.equal(header.windowTokens, 100_000);
      assert.equal(header.percent, 28);
      const model = botHeaderModel(header, "en");
      assert.equal(model.usageLabel, "28% · 28K / 100K");
      assert.equal(model.stewardManaged, true);
    } finally {
      tmp.cleanup();
    }
  });

  it("a host usage report may carry the window; no usage at all stays unknown", async () => {
    const withSource = createTempWorkbench({
      contextUsage: async () => ({ contextTokens: 50_000, windowTokens: 200_000 }),
    });
    try {
      const { sessionId } = await setupBot(withSource);
      const header = await withSource.server.botHeader(sessionId);
      assert.equal(header.percent, 25);
      assert.equal(header.windowTokens, 200_000);
    } finally {
      withSource.cleanup();
    }
    const bare = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(bare);
      const header = await bare.server.botHeader(sessionId);
      assert.equal(header.contextTokens, null);
      assert.equal(header.percent, null);
      assert.match(botHeaderModel(header, "en").usageLabel, /context unknown/);
    } finally {
      bare.cleanup();
    }
  });
});

describe("PR-13 execution Agent memory + lifecycle logging", () => {
  it("dispatch injects global + target-workspace memory only, and logs agent_task", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.server.store.registerWorkspace({ workspaceId: "ws-b", name: "B", dir: tmp.projectDir });
      writeLayerFile(tmp.dataDir, "workspaces/ws-b/conventions.md", `- ${OTHER_WS_SECRET}\n`);
      writeLayerFile(tmp.dataDir, "workspaces/ws-b/cognition.md", `# 认知\n\n- ${OTHER_WS_SECRET}\n`);
      writeBotFile(tmp.dataDir, "other-bot", "conventions.md", `- ${OTHER_BOT_SECRET}\n`);
      const { sessionId: botSession } = await setupBot(tmp);

      const view = await tmp.server.delegateToAgent(botSession, {
        role: "dev",
        brief: "Fix the port mirror counter",
      });
      assert.equal(view.status, "running");
      const execControl = tmp.fakeHost.controlFor(view.execSession ?? "");
      assert.equal(execControl.inputs.length, 1);
      const dispatched = execControl.inputs[0]?.text ?? "";
      assert.ok(dispatched.includes(GLOBAL_RULE), "global conventions injected");
      assert.ok(dispatched.includes(WS_RULE), "target workspace conventions injected");
      assert.ok(dispatched.includes(WS_COGNITION), "target workspace cognition injected");
      assert.ok(dispatched.includes("Fix the port mirror counter"), "brief included");
      assert.ok(!dispatched.includes(OTHER_WS_SECRET), "other workspace never injected");
      assert.ok(!dispatched.includes(OTHER_BOT_SECRET), "other Bot private memory never injected");
      assert.ok(!dispatched.includes(BOT_RULE), "delegating Bot private layer never injected");

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const delegation = seed.getDelegation(view.execId);
        assert.ok(delegation);
        const task = seed.getEvent(delegation.brief_event);
        assert.equal(task?.kind, "agent_task");
        assert.equal(task?.session_id, botSession);
        assert.equal(task?.workspace_id, "ws-a");
        assert.equal(task?.bot_id, "planner");
        assert.equal(JSON.parse(task?.meta_json ?? "{}").exec_id, view.execId);
        // Idempotent dedupe on (session, exec_id): re-appending the same key returns the same row.
        const again = seed.append({
          actor: "bot",
          kind: "agent_task",
          content: "duplicate dispatch attempt",
          sessionId: botSession,
          dedupeKey: `agent_task:${botSession}:${view.execId}`,
        });
        assert.equal(again.id, task?.id);
      } finally {
        seed.close();
      }

      // Finish: agent_result event + agent_run episode, searchable afterwards.
      execControl.setAnswerText("Done: counter fixed, tests pass");
      const sweep = await tmp.server.reconcileDelegations();
      assert.equal(sweep.outcomes[0]?.status, "done");
      const seed2 = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const delegation = seed2.getDelegation(view.execId);
        assert.equal(delegation?.status, "done");
        const result = delegation?.result_event != null ? seed2.getEvent(delegation.result_event) : undefined;
        assert.equal(result?.kind, "agent_result");
        assert.match(result?.content ?? "", /counter fixed/);
        const episodes = seed2
          .listEpisodes({ botId: "planner", limit: 10 })
          .filter((episode) => episode.kind === "agent_run");
        assert.equal(episodes.length, 1);
        assert.equal(episodes[0]?.start_event_id, delegation?.brief_event);
        assert.equal(episodes[0]?.end_event_id, delegation?.result_event);
        const hits = seed2.memory_search({ query: "counter fixed" });
        assert.ok(
          hits.some((hit) => hit.kind === "episode" && hit.id === episodes[0]?.id),
          "agent_run episode findable via memory_search",
        );
      } finally {
        seed2.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("a brief targeting a forbidden path is blocked before any delegation exists", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId: botSession } = await setupBot(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 不要修改 /srv/protected/ 目录\n");
      await assert.rejects(
        tmp.server.delegateToAgent(botSession, {
          role: "dev",
          brief: "Regenerate /srv/protected/thrift.cc now",
        }),
        /Blocked by user convention \(bot\)/,
      );
      const checked = await tmp.server.checkDelegation(botSession, {});
      assert.equal(checked.delegations.length, 0, "no delegation persisted");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 1, "only the Bot session was created");
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const audit = seed.listRecentEvents(10).find((e) => e.kind === "tool_prohibition_blocked");
        assert.ok(audit, "audit event written");
        assert.match(audit.content, /不要修改 \/srv\/protected\//);
        assert.equal(audit.session_id, botSession);
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("worker tool guard returns the block as a tool error without delegating", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 不要 force push\n");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);
      const tool = extensionTool(worker, "delegate_to_agent");
      const result = await tool.execute(
        { role: "dev", brief: "push with git push --force to ship it" },
        { conversationId: sessionId },
        {},
      );
      // Brief text alone is not a shell command: force-push conventions
      // judge commands, so this delegates; the path rule is the
      // delegation-target gate (asserted in the previous test).
      assert.notEqual(result.isError, true);
      const checked = await tmp.server.checkDelegation(sessionId, {});
      assert.equal(checked.delegations.length, 1);
      // And the bridge verdict itself blocks the actual command form.
      const verdict = await tmp.server.checkToolProhibition(sessionId, {
        toolName: "bash",
        command: "git push --force origin main",
      });
      assert.equal(verdict.blocked, true);
      assert.equal(verdict.layer, "bot");
      assert.match(verdict.message, /不要 force push/);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-13 beforeTool gate + execution-session fallback", () => {
  it("beforeTool blocks a prohibited host-tool call and allows safe ones", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 不要 force push\n");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);
      const handlers = worker
        .extension()
        .hooks?.find((entry) => entry.task === "pi.tool")?.handlers as {
        beforeTool: (
          call: { id: string; name: string; arguments: Record<string, unknown> },
          api: { conversationId: string; now: () => number },
          context: object,
        ) => Promise<{ block?: string } | undefined>;
      };
      assert.ok(handlers, "pi.tool hook registered");
      const blocked = await handlers.beforeTool(
        { id: "c1", name: "bash", arguments: { command: "git push --force origin main" } },
        { conversationId: sessionId, now: () => 0 },
        {},
      );
      assert.match(blocked?.block ?? "", /Blocked by user convention \(bot\): - 不要 force push|不要 force push/);
      const allowed = await handlers.beforeTool(
        { id: "c2", name: "bash", arguments: { command: "git status" } },
        { conversationId: sessionId, now: () => 0 },
        {},
      );
      assert.equal(allowed, undefined);
      const readOnly = await handlers.beforeTool(
        { id: "c3", name: "memory_search", arguments: { query: "force push" } },
        { conversationId: sessionId, now: () => 0 },
        {},
      );
      assert.equal(readOnly, undefined);
    } finally {
      tmp.cleanup();
    }
  });

  it("execution sessions are gated by the delegating Bot's conventions", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId: botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, {
        role: "dev",
        brief: "Fix the counter",
      });
      assert.ok(view.execSession);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 不要修改 /srv/protected/ 目录\n");
      // The exec session id is not a Bot session, yet the check resolves
      // through the delegation to the Bot's layers (fresh from disk).
      const verdict = await tmp.server.checkToolProhibition(view.execSession, {
        toolName: "write",
        args: { path: "/srv/protected/x.ts" },
      });
      assert.equal(verdict.blocked, true);
      assert.equal(verdict.layer, "bot");
      const allowed = await tmp.server.checkToolProhibition(view.execSession, {
        toolName: "write",
        args: { path: "/srv/free/x.ts" },
      });
      assert.equal(allowed.blocked, false);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const audit = seed.listRecentEvents(10).find((e) => e.kind === "tool_prohibition_blocked");
        assert.equal(audit?.session_id, view.execSession, "audit recorded under the exec session");
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe("QA Round 1 P1-1/P1-2: idle execution + turn-boundary safety", () => {
  it("idle manual rollover executes via the worker poll (part/epoch advance, rows written)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);

      const queued = tmp.server.requestBotRollover("planner", "manual");
      assert.equal(queued.pending_rollover, "manual");
      assert.equal(queued.part, 1);
      assert.equal(conversation.resetCalls.length, 0, "server alone never resets");

      assert.equal(await worker.pollPendingRollover(), true, "idle poll executes the rollover");
      assert.equal(conversation.resetCalls.length, 1);
      const session = await tmp.server.botSession(sessionId);
      assert.equal(session.part, 2);
      assert.equal(session.epoch, 2);
      assert.equal(session.pending_rollover, null);

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const closed = seed.listParts(10).find((part) => part.part === 1);
        assert.ok(closed, "part 1 row exists");
        assert.ok(closed.ended_at !== null);
        assert.ok(closed.handoff?.includes(BOT_RULE), "handoff pack verbatim");
        const episode = seed.listEpisodes({ botId: "planner", limit: 10 }).find((e) => e.id === closed?.episode_id);
        assert.equal(episode?.title, "Part rollover");
        assert.ok(episode?.summary.includes("part 1 → 2"), "structured summary coordinates");
        assert.ok(!episode?.summary.includes("用户约束"), "summary carries no localized handoff text");
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("the pending poll timer wakes an idle worker without any manual drive", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation, { pendingPollMs: 25 });
      try {
        tmp.server.requestBotRollover("planner", "manual");
        const deadline = Date.now() + 4000;
        let part = 1;
        while (Date.now() < deadline) {
          part = (await tmp.server.botSession(sessionId)).part;
          if (part === 2) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(part, 2, "timer poll executed the idle rollover");
        assert.equal(conversation.resetCalls.length, 1);
      } finally {
        worker.stopPendingPoll();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("(a) mid-tool-loop beforeRequest with pending rollover does NOT reset; (b) onRunEnd executes it", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      assert.equal(requestContinuesToolLoop(TOOL_LOOP), true);
      const conversation = new FakeConversation(sessionId, TOOL_LOOP);
      const worker = makeWorker(tmp, sessionId, conversation);
      const gen = generationHook(worker);
      const api: HookApi & RunEndApi = { conversationId: sessionId, now: () => 0 };

      tmp.server.requestBotRollover("planner", "manual");
      await gen.beforeRequest({ messages: TOOL_LOOP }, api, {});
      // Fire-and-forget pickup must have refused (tool loop): give any
      // stray async work a chance to run, then prove nothing reset.
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(conversation.resetCalls.length, 0, "never reset inside a tool loop");
      assert.equal(worker.inActiveTurn, true);
      assert.ok((await tmp.server.botSession(sessionId)).pending_rollover != null, "still queued");

      gen.onRunEnd({ kind: "answered", taskId: "qa-turn-1" }, api, {});
      await worker.whenIdle();
      assert.equal(conversation.resetCalls.length, 1, "onRunEnd executes the queued rollover");
      assert.equal(worker.inActiveTurn, false);
      const session = await tmp.server.botSession(sessionId);
      assert.equal(session.part, 2);
      assert.equal(session.pending_rollover, null);
    } finally {
      tmp.cleanup();
    }
  });

  it("(c) an aborted run clears active-turn state so the next poll can execute", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TOOL_LOOP);
      const worker = makeWorker(tmp, sessionId, conversation);
      const gen = generationHook(worker);
      const api: HookApi & RunEndApi = { conversationId: sessionId, now: () => 0 };

      tmp.server.requestBotRollover("planner", "manual");
      await gen.beforeRequest({ messages: TOOL_LOOP }, api, {});
      assert.equal(worker.inActiveTurn, true);
      assert.equal(await worker.pollPendingRollover(), false, "poll refuses while a turn is active");

      gen.onRunEnd({ kind: "unanswered", reason: "aborted", taskId: "qa-turn-2" }, api, {});
      await worker.whenIdle();
      assert.equal(worker.inActiveTurn, false, "abort clears the flag in finally");
      assert.equal(conversation.resetCalls.length, 0, "unanswered ends do not evaluate steward");

      assert.equal(await worker.pollPendingRollover(), true, "next idle poll executes cleanly");
      assert.equal(conversation.resetCalls.length, 1);
      assert.equal((await tmp.server.botSession(sessionId)).part, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("parts rows carry entry anchors when the host provides them (P2-5)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const withEntries = [
        { role: "system", content: "sys", timestamp: 1, entryId: "e0" },
        { role: "user", content: "做端口镜像", timestamp: 2, entryId: "e1" },
        { role: "assistant", content: [{ type: "text", text: "好" }], timestamp: 3, entryId: "e2" },
      ] as unknown as Message[];
      const conversation = new FakeConversation(sessionId, withEntries);
      const worker = makeWorker(tmp, sessionId, conversation);
      tmp.server.requestBotRollover("planner", "manual");
      assert.equal(await worker.pollPendingRollover(), true);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const parts = seed.listParts(10);
        const closed = parts.find((part) => part.part === 1);
        const opened = parts.find((part) => part.part === 2);
        assert.equal(closed?.end_entry, "e2", "closed part ends at the last entry");
        assert.ok(opened?.start_entry != null && opened.start_entry.length > 0, "new part carries its start anchor");
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe("QA Round 1 P2-4/P2-6: structured notice + git HEAD branch resolution", () => {
  it("rollover notice renders through the catalog in both locales", () => {
    const done = { kind: "done", part: 2, epoch: 2 } as const;
    assert.equal(rolloverNoticeText(done, messages.en), "New segment started · Part 2 · Epoch 2");
    assert.equal(rolloverNoticeText(done, messages.zh), "已换新段 · 段 2 · epoch 2");
    assert.equal(rolloverNoticeText({ kind: "pending" }, messages.en), messages.en.pendingRolloverHint);
    assert.equal(rolloverNoticeText({ kind: "pending" }, messages.zh), messages.zh.pendingRolloverHint);
    assert.equal(rolloverNoticeText({ kind: "doneGeneric" }, messages.en), messages.en.rolloverDone);
  });

  it("git commit on a protected HEAD branch is blocked from .git/HEAD; feature branches pass", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId: botSession } = await setupBot(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 不要直接提交到 main/master\n");
      const gitDir = join(tmp.projectDir, ".git");
      mkdirSync(gitDir, { recursive: true });
      const writeHead = (content: string): void => writeFileSync(join(gitDir, "HEAD"), content, "utf8");

      writeHead("ref: refs/heads/main\n");
      const onMain = await tmp.server.checkToolProhibition(botSession, {
        toolName: "bash",
        command: "git commit -am wip",
      });
      assert.equal(onMain.blocked, true, "direct commit on main blocked via HEAD");
      assert.equal(onMain.kind, "protected_branch");

      writeHead("ref: refs/heads/feat/login\n");
      const onFeature = await tmp.server.checkToolProhibition(botSession, {
        toolName: "bash",
        command: "git commit -am wip",
      });
      assert.equal(onFeature.blocked, false, "feature branch commits pass");

      writeHead("0123456789abcdef0123456789abcdef01234567\n"); // detached HEAD
      const detached = await tmp.server.checkToolProhibition(botSession, {
        toolName: "bash",
        command: "git commit -am wip",
      });
      assert.equal(detached.blocked, false, "detached HEAD is unknown-branch: never guessed");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("QA Round 2: Chord context + dormant-worker wake", () => {
  it("UI rollover request wakes the session worker via the host adapter", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const record = await tmp.server.requestBotRolloverForSession(sessionId, "manual");
      assert.equal(record.pending_rollover, "manual");
      assert.deepEqual(tmp.fakeHost.wakeCalls, [sessionId], "SessionStart wake issued");
      assert.equal(tmp.server.lastWakeError, null);
    } finally {
      tmp.cleanup();
    }
  });

  it("idle sweep wakes the worker when it claims a pending rollover", async () => {
    const tmp = createTempWorkbench({ idleRolloverThresholdMs: 1000 });
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.append({
        actor: "bot",
        kind: "message",
        content: "旧消息",
        ts: new Date(Date.now() - 60_000).toISOString(),
      });
      seed.close();
      const results = await tmp.server.sweepIdleBotSessions({
        idleBotIds: ["planner"],
        metrics: { planner: { contextTokens: 10 } },
      });
      assert.equal(results[0]?.pendingRollover, true);
      assert.deepEqual(tmp.fakeHost.wakeCalls, [sessionId]);
    } finally {
      tmp.cleanup();
    }
  });

  it("poll executes with the supplied genuine context, never the bare ambient {}", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const sentinel = { genuine: "chord-context", value: () => undefined };
      const worker = new BotWorker({
        sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(conversation),
        pendingPollMs: 0,
        contextSupplier: () => sentinel as never,
      });
      tmp.server.requestBotRollover("planner", "manual");
      assert.equal(await worker.pollPendingRollover(), true);
      assert.equal(conversation.resetCalls[0]?.context, sentinel, "reset received the resolved context");
      assert.equal(worker.pollError, null);
    } finally {
      tmp.cleanup();
    }
  });

  it("poll failures surface via pollError (warned once per distinct error), never silent", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const failingBridge = {
        ...tmp.server,
        botSession: async (): Promise<never> => {
          throw new Error("chord: invalid context token");
        },
      };
      const worker = new BotWorker({
        sessionId,
        bridge: failingBridge as never,
        harness: new FakeHarness(conversation),
        pendingPollMs: 0,
      });
      const warns: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warns.push(args.map(String).join(" "));
      };
      try {
        assert.equal(await worker.pollPendingRollover(), false);
        assert.match(worker.pollError ?? "", /pending-rollover poll failed: chord: invalid context token/);
        assert.equal(await worker.pollPendingRollover(), false);
        assert.equal(warns.length, 1, "same error warned once, not every poll");
      } finally {
        console.warn = originalWarn;
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("beforeRequest AWAITS the pending pickup at a brand-new user turn (no race)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);
      const gen = generationHook(worker);
      const api: HookApi & RunEndApi = { conversationId: sessionId, now: () => 0 };
      tmp.server.requestBotRollover("planner", "manual");
      const result = await gen.beforeRequest({ messages: TRANSCRIPT }, api, {});
      assert.ok(result, "request still returns injected messages");
      assert.equal(conversation.resetCalls.length, 1, "pickup completed before beforeRequest returned");
      assert.equal((await tmp.server.botSession(sessionId)).part, 2);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("QA Round 2 (peer): real Chord Context validation", () => {
  it(
    "resolveBridgeContext yields a genuine Chord context and poll reset receives one",
    { skip: piRoamPeer === null },
    async () => {
      assert.equal(isChordContext(resolveBridgeContext(undefined)), true, "BACKGROUND_CONTEXT is genuine");
      const tmp = createTempWorkbench();
      try {
        const { sessionId } = await setupBot(tmp);
        const conversation = new FakeConversation(sessionId, TRANSCRIPT);
        // No supplier and a bare-{} ambient: resolution must still
        // land on the genuine background context, never {}.
        const worker = new BotWorker({
          sessionId,
          bridge: tmp.server,
          harness: new FakeHarness(conversation),
          pendingPollMs: 0,
          context: {},
          contextSupplier: () => ({}),
        });
        tmp.server.requestBotRollover("planner", "manual");
        assert.equal(await worker.pollPendingRollover(), true);
        const resetContext = conversation.resetCalls[0]?.context;
        assert.equal(isChordContext(resetContext), true, "reset() received a real Chord Context");
      } finally {
        tmp.cleanup();
      }
    },
  );
});

describe("QA Round 3: startup poll + held wake + sweep lease reset + localized reasons", () => {
  it("worker runs an immediate startup poll (pollOnStart) without waiting for the interval", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      tmp.server.requestBotRollover("planner", "manual");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = new BotWorker({
        sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(conversation),
        pendingPollMs: 0,
        pollOnStart: true,
      });
      await worker.whenIdle();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(conversation.resetCalls.length, 1, "startup poll executed the pending rollover");
      assert.equal((await tmp.server.botSession(sessionId)).part, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("wakeSession HOLDS SessionStart inside the root scope until completion (or timeout)", async () => {
    const { createPiRoamSessionHost } = await import("../piroam-host.ts");
    let held = false;
    const gets: unknown[] = [];
    const rootFn = async <T>(fn: (root: unknown) => Promise<T>): Promise<T> => {
      held = true;
      try {
        return await fn({
          get: async (contract: unknown, params: unknown) => {
            gets.push([contract, params]);
            return {};
          },
        });
      } finally {
        held = false;
      }
    };
    const host = createPiRoamSessionHost({
      rootFn: rootFn as never,
      sessionStartContract: { name: "pi.sessions.start" },
    });
    assert.ok(host.wakeSession, "adapter exposes wakeSession");
    let calls = 0;
    const heldDuring: boolean[] = [];
    await host.wakeSession(
      "sess-1",
      () => {
        calls += 1;
        heldDuring.push(held);
        return calls >= 3;
      },
      { timeoutMs: 5000, pollMs: 5 },
    );
    assert.equal(gets.length, 1, "SessionStart held exactly once");
    assert.deepEqual(heldDuring, [true, true, true], "handle stayed held until completion predicate passed");
    assert.equal(held, false, "released only after completion");

    // Timeout path: never-completing predicate still releases at the deadline.
    let timeoutCalls = 0;
    const started = Date.now();
    await host.wakeSession(
      "sess-1",
      () => {
        timeoutCalls += 1;
        return false;
      },
      { timeoutMs: 40, pollMs: 5 },
    );
    assert.ok(Date.now() - started >= 40, "held until the timeout elapsed");
    assert.ok(timeoutCalls >= 2);
    assert.equal(held, false);
  });

  it("sweep releases a dead worker's expired claimed lease to pending/null/null", async () => {
    const tmp = createTempWorkbench({ idleRolloverThresholdMs: 0 });
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const dead = seed.claimStewardOperation({
        action: "switch",
        reason: "manual",
        ownerToken: "dead-worker",
        leaseMs: 1,
        now: Date.now() - 60_000,
      });
      seed.close();
      assert.equal(dead.operation.state, "claimed");

      await tmp.server.sweepIdleBotSessions({
        idleBotIds: ["planner"],
        metrics: { planner: { contextTokens: 10, userRequestedSwitch: true } },
      });
      const seed2 = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const op = seed2.getStewardOperation(dead.operation.operation_id);
        assert.equal(op?.state, "pending", "expired claimed lease reset to pending");
        assert.equal(op?.owner_token, null);
        assert.equal(op?.lease_expires_at, null);
      } finally {
        seed2.close();
      }
      assert.ok(tmp.fakeHost.wakeCalls.includes(sessionId), "sweep woke the worker");
    } finally {
      tmp.cleanup();
    }
  });

  it("rollover reasons localize through the catalog (codes, never raw prose)", async () => {
    const { rolloverReasonCode, rolloverReasonLabel } = await import("../messages.ts");
    assert.equal(rolloverReasonCode("Pending rollover from a mid-turn manual switch; executing at the turn boundary"), "manual");
    assert.equal(rolloverReasonCode("idle_boundary: bot session idle past the rollover threshold"), "idle_boundary");
    assert.equal(rolloverReasonCode("model_switch: bot model changed"), "model_switch");
    assert.equal(rolloverReasonCode("Context 999 reached the hard ceiling 950"), "overflow");
    assert.equal(rolloverReasonLabel("manual", "zh"), "手动换段");
    assert.equal(rolloverReasonLabel("manual", "en"), "Manual rollover");
    assert.equal(rolloverReasonLabel("idle_boundary", "zh"), "空闲边界");
    assert.equal(rolloverReasonLabel("idle_boundary", "en"), "Idle boundary");

    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      tmp.server.requestBotRollover("planner", "manual");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);
      assert.equal(await worker.pollPendingRollover(), true);
      const header = await tmp.server.botHeader(sessionId);
      assert.equal(header.lastRolloverReason, "manual", "header carries the structured code");
      assert.equal(botHeaderModel(header, "zh").lastRolloverLabel, "手动换段");
      assert.equal(botHeaderModel(header, "en").lastRolloverLabel, "Manual rollover");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("QA Round 5: cold-start harness race + staging timer lifecycle", () => {
  it("factory with NO SessionHarness yet still contributes; harness arrival (live) polls and completes the rollover", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      tmp.server.requestBotRollover("planner", "manual");
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const fakeHarness = new FakeHarness(conversation);
      const host = new FakeFacetHost();
      setupWorkerFacet(host, { bridge: tmp.server, sessionId, pendingPollMs: 0 });
      const self = new FakeFacetSelf();
      const factory = host.factoryFor(BotSessionObject) as (params: unknown, self: unknown) => unknown;
      factory({}, self);
      assert.ok(
        self.contributions.some((entry) => entry.registry === HarnessPlugins),
        "extension contributed synchronously despite missing harness (no terminal return {})",
      );
      self.goLive();
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(conversation.resetCalls.length, 0, "no harness yet: poll returns cleanly, op untouched");
      assert.ok((await tmp.server.botSession(sessionId)).pending_rollover != null);

      self.setRegistryValue(SessionHarness, { durable: fakeHarness });
      const deadline = Date.now() + 4000;
      let part = 1;
      while (Date.now() < deadline) {
        part = (await tmp.server.botSession(sessionId)).part;
        if (part === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(part, 2, "harness arrival triggered poll -> rollover completed");
      assert.equal(conversation.resetCalls.length, 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("staging (factory only) starts ZERO timers/polls; onLive starts polling; abort stops it cleanly", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      let botSessionCalls = 0;
      const countingBridge = Object.create(tmp.server) as typeof tmp.server;
      const originalBotSession = tmp.server.botSession.bind(tmp.server);
      countingBridge.botSession = async (id: string) => {
        botSessionCalls += 1;
        return originalBotSession(id);
      };
      const host = new FakeFacetHost();
      setupWorkerFacet(host, { bridge: countingBridge, sessionId, pendingPollMs: 20 });
      const self = new FakeFacetSelf();
      const factory = host.factoryFor(BotSessionObject) as (params: unknown, self: unknown) => unknown;
      factory({}, self);
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(botSessionCalls, 0, "staging pass: zero polls, zero timers");

      self.goLive();
      const deadline = Date.now() + 4000;
      while (botSessionCalls === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(botSessionCalls > 0, "onLive started polling");

      self.abortLive();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const settledCount = botSessionCalls;
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(botSessionCalls, settledCount, "abort stopped the poll timer (no leak)");
    } finally {
      tmp.cleanup();
    }
  });
});
