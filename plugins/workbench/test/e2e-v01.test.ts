// PR-6 end-to-end v0.1 chain, one continuous pass through the real
// sole-writer server and a Bot worker (fake host/conversation):
//
//   register workspace + Bot (UI create command)
//   → conventions saved by the UI + cognition seeded
//   → beforeRequest memory injection (transcript stays clean)
//   → read-only memory retrieval (`memory_search` tool)
//   → delegate to an execution Agent → reconcile → exactly-once
//     summary delivered to the Bot
//   → cognition rollback via the UI bridge
//   → manual rollover via the UI bridge: persisted pending, never
//     mid-turn, executed by the worker at its idle boundary
//     (part increments, pending clears).
//
// The intermediate asserts pin the invariants each leg depends on,
// so a break anywhere in the chain fails here with the leg named.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GenerationHooks, Message, RunEndApi } from "../host.ts";
import { BotWorker } from "../worker.ts";
import { workbenchUiImplementation } from "../server.ts";
import {
  FakeConversation,
  FakeHarness,
  callTool,
  createTempWorkbench,
  openSeedMemory,
} from "./helpers.ts";

const SYSTEM: Message = { role: "system", content: "You are Planner.", timestamp: 1 };
const USER: Message = { role: "user", content: "先看方案对比，再决定端口镜像怎么做", timestamp: 2 };

describe("v0.1 end-to-end chain", () => {
  it("register → inject → retrieve → delegate → reconcile → rollback → rollover", async () => {
    const tmp = createTempWorkbench();
    try {
      const ui = workbenchUiImplementation(tmp.server);

      // 1) Register workspace + Bot through the UI command's server half.
      const created = (await ui.createWorkspaceBot(
        {
          input: {
            workspace: { workspaceId: "ws-e2e", name: "E2E", dir: tmp.projectDir },
            bot: { botId: "planner", name: "Planner", workspaceId: "ws-e2e", mainModel: "acme/main" },
          },
        },
        {},
      )) as { bot: { sessionId: string | null } };
      const sessionId = created.bot.sessionId;
      assert.ok(sessionId, "Bot session bound by createWorkspaceBot");

      // 2) Conventions via the UI bridge (user-only write path) + seeded
      //    cognition v1 → v2 (history holds v1 for the rollback leg).
      const conventionsText = "- 方案确认前不要派 Agent 改代码，汇报先说结论。\n";
      await ui.saveConventions({ botId: "planner", content: conventionsText }, {});
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-e2e");
      const event = seed.append({ actor: "user", kind: "message", content: "先看方案对比：端口镜像验收口径" });
      seed.createEpisode({
        kind: "chat_segment",
        title: "方案讨论",
        summary: "比较两种端口镜像方案，验收口径为输出聚合",
        startEventId: event.id,
        endEventId: event.id,
      });
      seed.rewriteCognition(`# 认知 v1\n\n- 用户倾向先看方案对比 [#e${event.id}]\n`);
      seed.rewriteCognition(`# 认知 v2\n\n- 用户倾向先看方案对比，验收口径已定 [#e${event.id}]\n`);
      seed.close();

      // 3) Bot worker: beforeRequest injects conventions + cognition
      //    snapshot into this request only — never the transcript.
      const conversation = new FakeConversation(sessionId, [SYSTEM, USER]);
      const worker = new BotWorker({
        sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(conversation),
      });
      const gen = worker.extension().hooks?.find((entry) => entry.task === "pi.generation")
        ?.handlers as GenerationHooks;
      assert.ok(gen, "generation hooks registered");
      const transcriptBefore = conversation.transcript.map((m) => ({ ...m }));
      const request: Message[] = [
        ...(await gen.beforeRequest({ messages: conversation.active }, { conversationId: sessionId, now: () => 0 }, {}))!
          .messages,
      ];
      const joined = request
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      assert.match(joined, /方案确认前不要派 Agent/, "conventions injected");
      assert.match(joined, /认知 v2/, "current cognition snapshot injected");
      assert.deepEqual(conversation.transcript, transcriptBefore, "injection never enters the transcript");

      // 4) Read-only retrieval through the worker's memory tool.
      const hits = (await callTool(
        worker,
        "memory_search",
        { query: "端口镜像验收" },
        sessionId,
      )) as Array<{ eventId?: number; id?: number }>;
      assert.ok(Array.isArray(hits) && hits.length >= 1, "memory_search finds the seeded event");
      const firstHit = hits[0] as Record<string, unknown>;
      const hitEventId = (firstHit["eventId"] ?? firstHit["id"]) as number;
      assert.equal(hitEventId, event.id);

      // 5) Delegate → execution session dispatched; reconcile finishes
      //    and delivers the concise summary to the Bot exactly once.
      const delegated = (await callTool(
        worker,
        "delegate_to_agent",
        { role: "dev", brief: "修复端口镜像计数：按端口聚合输出" },
        sessionId,
      )) as { execId: string; status: string; execSession: string | null };
      assert.equal(delegated.status, "running");
      assert.ok(delegated.execSession);
      const execControl = tmp.fakeHost.controlFor(delegated.execSession!);
      execControl.setAnswerText("完成：端口镜像计数已按端口聚合，测试通过");
      tmp.fakeHost.controlFor(sessionId).setAnswerResult({ state: "idle", answers: [] });
      const sweep = await tmp.server.reconcileDelegations();
      assert.equal(sweep.outcomes[0]?.status, "done");
      assert.equal(sweep.outcomes[0]?.delivered, true);
      const botControl = tmp.fakeHost.controlFor(sessionId);
      assert.equal(botControl.inputsWithRequestId(`result:${delegated.execId}`).length, 1);
      const checked = (await callTool(worker, "check_delegation", { execId: delegated.execId }, sessionId)) as {
        delegation: { status: string; delivered: boolean; summary: string } | null;
      };
      assert.equal(checked.delegation?.status, "done");
      assert.equal(checked.delegation?.delivered, true);
      assert.match(checked.delegation?.summary ?? "", /完成：端口镜像计数/);

      // 6) Cognition rollback via the UI bridge: v2 → v1, v2 snapshotted.
      const panelBefore = await tmp.server.cognitionPanel("planner");
      assert.match(panelBefore.current, /认知 v2/);
      const target = panelBefore.history.find((entry) => /认知 v1/.test(entry.content));
      assert.ok(target, "v1 present in history");
      const rolled = await tmp.server.rollbackCognition("planner", target.name);
      assert.match(rolled.panel.current, /认知 v1/);
      assert.ok(rolled.panel.history.some((entry) => /认知 v2/.test(entry.content)), "replaced v2 kept in history");

      // 7) Manual rollover: UI request persists pending only; a skipped
      //    (aborted) run-end must not execute it; the worker's idle
      //    boundary executes exactly once: part 1 → 2, pending cleared.
      const api: RunEndApi = { conversationId: sessionId, now: () => 0 };
      await ui.requestBotRollover({ sessionId, reason: "manual" }, {});
      assert.equal((await tmp.server.botSession(sessionId)).pending_rollover, "manual");
      assert.equal(conversation.resetCalls.length, 0, "never mid-turn");
      gen.onRunEnd({ kind: "unanswered", reason: "aborted", taskId: "run-aborted-1" }, api, {});
      // onRunEnd is fire-and-forget on the worker queue; give the queue a
      // microtask turn via an idle-boundary-free probe: pending must survive.
      await Promise.resolve();
      assert.equal((await tmp.server.botSession(sessionId)).pending_rollover, "manual", "aborted end skips execution");
      assert.equal(conversation.resetCalls.length, 0);

      const before = await tmp.server.botSession(sessionId);
      await worker.runIdleBoundary({ contextTokens: 10, completed: true });
      const after = await tmp.server.botSession(sessionId);
      assert.equal(conversation.resetCalls.length, 1, "worker executed the rollover exactly once");
      assert.equal(after.part, before.part + 1, "part increments cleanly");
      assert.equal(after.epoch, before.epoch + 1);
      assert.equal(after.pending_rollover, null);

      // 8) Final sidebar snapshot reflects the whole chain.
      const snapshot = await tmp.server.workbenchSnapshot();
      const group = snapshot.workspaces.find((entry) => entry.workspace.workspaceId === "ws-e2e");
      assert.ok(group);
      const botView = group.bots.find((bot) => bot.bot.botId === "planner");
      assert.equal(botView?.session?.part, after.part);
      assert.equal(botView?.executions[0]?.status, "done");
      assert.equal(botView?.executions[0]?.delivered, true);
    } finally {
      tmp.cleanup();
    }
  });
});
