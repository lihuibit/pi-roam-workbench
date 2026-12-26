// PR-6 server UI bridge: conventions editor (user UI writes,
// model side structurally cannot), cognition panel (current + last
// 5 history + pending checks + one-click rollback), the sidebar
// snapshot and Bot header, session-scoped rollover requests, and
// the create-workspace/Bot command. Everything crosses the wire
// shapes (`workbenchUiImplementation` dispatch) against the real
// sole-writer `WorkbenchServer`, never a direct file shortcut.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  BOT_PROFILE_TOOL_NAMES,
  MEMORY_TOOL_NAMES,
  DELEGATION_TOOL_NAMES,
  WORKBENCH_BRIDGE_METHODS,
  WORKBENCH_UI_METHODS,
  WorkbenchUiContract,
} from "../contract.ts";
import { BotWorker } from "../worker.ts";
import {
  FakeConversation,
  FakeHarness,
  callTool,
  createTempWorkbench,
  openSeedMemory,
  type TempWorkbench,
} from "./helpers.ts";
import { workbenchBridgeImplementation, workbenchUiImplementation } from "../server.ts";

async function setupBot(tmp: TempWorkbench, botId = "planner"): Promise<{ sessionId: string }> {
  tmp.server.store.registerBot({ botId, name: botId, workspaceId: "ws-a", mainModel: "main-model" });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  return { sessionId: bot.sessionId };
}

function uiOf(tmp: TempWorkbench) {
  return workbenchUiImplementation(tmp.server);
}

describe("conventions panel: UI writes, model side cannot", () => {
  it("UI read/save round-trips verbatim through the bridge and lands in conventions.md", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const ui = uiOf(tmp);
      const before = (await ui.readConventions({ botId: "planner" }, {})) as { content: string };
      assert.equal(before.content, "");

      const text = "- [#e1] 方案没经我确认之前，不要派 Agent 改代码。\n- 汇报先说结论。\n";
      const saved = (await ui.saveConventions({ botId: "planner", content: text }, {})) as {
        botId: string;
        content: string;
        eventId: number;
      };
      assert.equal(saved.botId, "planner");
      assert.equal(saved.content, text);
      assert.ok(saved.eventId > 0, "save records an audit event");

      const onDisk = readFileSync(join(tmp.dataDir, "bots", "planner", "conventions.md"), "utf8");
      assert.equal(onDisk, text);
      const reread = (await ui.readConventions({ botId: "planner" }, {})) as { content: string };
      assert.equal(reread.content, text);
      assert.ok(sessionId.length > 0);
    } finally {
      tmp.cleanup();
    }
  });

  it("model-side worker bridge has NO conventions write (structural), and its tools cannot write the file", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      // The worker bridge surface is exactly the PR-4/PR-5 methods: no
      // saveConventions/readConventions names exist on it at all.
      assert.ok(!WORKBENCH_BRIDGE_METHODS.includes("saveConventions" as never));
      assert.ok(!WORKBENCH_BRIDGE_METHODS.includes("readConventions" as never));
      assert.ok(WORKBENCH_UI_METHODS.includes("saveConventions"));
      const workerSide = workbenchBridgeImplementation(tmp.server);
      assert.deepEqual(Object.keys(workerSide).sort(), [...WORKBENCH_BRIDGE_METHODS].sort());
      // The UI-only surface exists only on its own contract.
      assert.equal((WorkbenchUiContract as { name: string }).name, "lihui.workbench.ui");
      assert.ok(!("saveConventions" in workerSide));

      // Seed conventions, snapshot the file, then exercise every model
      // write-ish path: no tool may change the file.
      const ui = uiOf(tmp);
      const text = "- 只有用户能改这条约定。\n";
      await ui.saveConventions({ botId: "planner", content: text }, {});
      const path = join(tmp.dataDir, "bots", "planner", "conventions.md");

      const conversation = new FakeConversation(sessionId, [
        { role: "system", content: "You are Planner.", timestamp: 1 },
      ]);
      const worker = new BotWorker({ sessionId, bridge: tmp.server, harness: new FakeHarness(conversation) });
      const toolNames = worker.extension().tools?.map((tool) => tool.name) ?? [];
      assert.deepEqual(toolNames, [...MEMORY_TOOL_NAMES, ...DELEGATION_TOOL_NAMES, ...BOT_PROFILE_TOOL_NAMES]);
      assert.ok(!toolNames.some((name) => name.toLowerCase().includes("convention")));
      // The profile tool can rename/re-profile the Bot but must not touch conventions.md.
      await callTool(worker, "update_bot_profile", { name: "Planner Renamed", profile: "负责方案与派活" }, sessionId);
      assert.equal(readFileSync(path, "utf8"), text, "update_bot_profile must not touch conventions.md");

      // memory_query is read-only: a write statement is refused as a
      // readable `isError` tool result (PR #14 §2 error contract).
      const queryTool = worker.extension().tools?.find((t) => t.name === "memory_query");
      assert.ok(queryTool);
      const refusedWrite = await queryTool.execute(
        { sql: "INSERT INTO events (content) VALUES ('x')" },
        { conversationId: sessionId },
        {},
      );
      assert.equal(refusedWrite.isError, true);
      assert.equal(refusedWrite.structuredOutput, undefined);
      // memory_bookmark appends an event (through the server) but must
      // not touch conventions.md.
      await callTool(worker, "memory_bookmark", { note: "请记住：先看方案" }, sessionId);
      // Unknown tool names (incl. a hypothetical conventions write) are refused by the bridge.
      await assert.rejects(
        () => tmp.server.memoryTool(sessionId, "save_conventions" as never, {} as never),
        /Unknown memory tool/,
      );
      assert.equal(readFileSync(path, "utf8"), text, "conventions.md untouched by every model-side path");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("cognition panel: history, pending checks, one-click rollback", () => {
  it("lists the last 5 versions newest-first, shows pending checks, rolls back with snapshot", async () => {
    const tmp = createTempWorkbench();
    try {
      await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const event = seed.append({ actor: "user", kind: "message", content: "种子事件" });
      for (let v = 1; v <= 7; v += 1) {
        seed.rewriteCognition(`# 认知 v${v}\n- 条目 v${v} [#e${event.id}]\n`);
      }
      seed.files.writePendingChecks([
        {
          id: "pc_e2e",
          scope: "bot",
          conventionEventId: event.id,
          conventionExcerpt: "方案确认前不要派 Agent",
          suspicion: "最近两次直接放行，疑似只针对小修复",
          evidenceEventIds: [event.id],
          status: "open",
          createdAt: "2026-12-25T00:00:00.000Z",
        },
      ]);
      seed.close();

      const panel = await tmp.server.cognitionPanel("planner");
      assert.match(panel.current, /v7/);
      assert.equal(panel.history.length, 5, "history capped at the newest 5");
      assert.match(panel.history[0]?.content ?? "", /v6/, "newest history first");
      assert.match(panel.history[4]?.content ?? "", /v2/, "oldest kept is v2 (v1 pruned)");
      assert.equal(panel.pendingChecks.length, 1);
      assert.equal(panel.pendingChecks[0]?.id, "pc_e2e");
      assert.match(panel.pendingChecks[0]?.suspicion ?? "", /放行/);

      // One-click rollback to the oldest kept version.
      const target = panel.history[4];
      assert.ok(target);
      const rolled = await tmp.server.rollbackCognition("planner", target.name);
      assert.equal(rolled.name, target.name);
      assert.match(rolled.panel.current, /条目 v2/);
      // The replaced v7 was snapshotted into history (still capped at 5).
      assert.ok(rolled.panel.history.some((entry) => /条目 v7/.test(entry.content)));
      assert.ok(rolled.panel.history.length <= 5);
      assert.equal(rolled.panel.pendingChecks.length, 1, "rollback does not touch pending checks");

      const seed2 = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      assert.match(seed2.readCognition(), /条目 v2/);
      assert.equal(seed2.listCognitionHistory().length, 5);
      seed2.close();

      // Traversal / unknown names are refused and change nothing.
      await assert.rejects(() => tmp.server.rollbackCognition("planner", "../conventions.md"), /Unknown cognition history/);
      await assert.rejects(() => tmp.server.rollbackCognition("planner", "nope.md"), /Unknown cognition history/);
      assert.match((await tmp.server.cognitionPanel("planner")).current, /条目 v2/);
    } finally {
      tmp.cleanup();
    }
  });

  it("rollback works through the wire dispatch too (botId + historyName args)", async () => {
    const tmp = createTempWorkbench();
    try {
      await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.rewriteCognition("# 认知 A\n");
      seed.rewriteCognition("# 认知 B\n");
      seed.close();
      const ui = uiOf(tmp);
      const panel = (await ui.cognitionPanel({ botId: "planner" }, {})) as {
        history: Array<{ name: string }>;
      };
      const name = panel.history[0]?.name;
      assert.ok(name);
      const result = (await ui.rollbackCognition({ botId: "planner", historyName: name }, {})) as {
        panel: { current: string };
      };
      assert.match(result.panel.current, /# 认知 A/);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("snapshot, Bot header, rollover request, create command (server UI bridge)", () => {
  it("snapshot groups workspaces with Bots and live execution statuses", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(sessionId, { role: "dev", brief: "做端口镜像计数" });
      const snapshot = await tmp.server.workbenchSnapshot();
      assert.equal(snapshot.workspaces.length, 1);
      const group = snapshot.workspaces[0];
      assert.equal(group?.workspace.workspaceId, "ws-a");
      assert.equal(group?.bots.length, 1);
      assert.equal(group?.bots[0]?.bot.botId, "planner");
      assert.equal(group?.bots[0]?.session?.part, 1);
      assert.deepEqual(
        group?.bots[0]?.executions.map((exec) => [exec.execId, exec.status, exec.execSession]),
        [[view.execId, view.status, view.execSession]],
      );
      assert.equal(view.status, "running");
    } finally {
      tmp.cleanup();
    }
  });

  it("botHeader resolves Bot sessions and throws for non-Bot sessions", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const header = await tmp.server.botHeader(sessionId);
      assert.equal(header.botId, "planner");
      assert.equal(header.part, 1);
      assert.equal(header.epoch, 1);
      assert.equal(header.pendingRollover, false);
      await assert.rejects(() => tmp.server.botHeader("sess-nobody"), /Unknown bot session/);
    } finally {
      tmp.cleanup();
    }
  });

  it("requestBotRollover (UI, session-scoped) persists pending_rollover only — nothing executes server-side", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, [
        { role: "system", content: "You are Planner.", timestamp: 1 },
      ]);
      void new BotWorker({ sessionId, bridge: tmp.server, harness: new FakeHarness(conversation) });
      const ui = uiOf(tmp);
      const record = (await ui.requestBotRollover({ sessionId, reason: "manual" }, {})) as {
        part: number;
        pending_rollover: string | null;
      };
      assert.equal(record.pending_rollover, "manual");
      assert.equal(record.part, 1, "part does not advance until the worker executes at its boundary");
      assert.equal(conversation.resetCalls.length, 0, "server never resets mid-turn");
      const header = await tmp.server.botHeader(sessionId);
      assert.equal(header.pendingRollover, true);
      await assert.rejects(() => ui.requestBotRollover({ sessionId: "sess-nobody" }, {}), /Unknown bot session/);
    } finally {
      tmp.cleanup();
    }
  });

  it("createWorkspaceBot registers workspace + Bot + session exactly once (command path)", async () => {
    const tmp = createTempWorkbench();
    try {
      const ui = uiOf(tmp);
      const created = (await ui.createWorkspaceBot(
        {
          input: {
            workspace: { workspaceId: "ws-c", name: "Gamma", dir: tmp.projectDir },
            bot: { botId: "critic", name: "Critic", workspaceId: "ws-c" },
          },
        },
        {},
      )) as { bot: { botId: string; sessionId: string | null } };
      assert.equal(created.bot.botId, "critic");
      assert.ok(created.bot.sessionId, "Bot session created and bound");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 1);
      // Re-running the create for the same Bot is a registry error, not a second session.
      await assert.rejects(
        () =>
          ui.createWorkspaceBot(
            {
              input: {
                workspace: { workspaceId: "ws-c", name: "Gamma", dir: tmp.projectDir },
                bot: { botId: "critic", name: "Critic", workspaceId: "ws-c" },
              },
            },
            {},
          ),
        /already registered/i,
      );
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 1, "no duplicate session creation");
      const snapshot = await tmp.server.workbenchSnapshot();
      assert.ok(snapshot.workspaces.some((group) => group.workspace.workspaceId === "ws-c"));
    } finally {
      tmp.cleanup();
    }
  });
});
