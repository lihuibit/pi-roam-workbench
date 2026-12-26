// PR #11: Bot identity/profile, three-layer conventions, native
// section delivery, long-context re-paste, explicit tool schemas,
// and beforeRequest host-entry preservation (MCP/tool updates).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Message, SystemMessage } from "../host.ts";
import { workbenchUiImplementation } from "../server.ts";
import {
  BotWorker,
  BOT_IDENTITY_SECTION_KEY,
  countTrailingToolSteps,
  shouldRepasteConventions,
} from "../worker.ts";
import {
  FakeConversation,
  FakeHarness,
  callTool,
  createTempWorkbench,
  writeBotFile,
  type TempWorkbench,
} from "./helpers.ts";

const SYSTEM: Message = { role: "system", content: "You are Planner.", timestamp: 1 };
const USER: Message = { role: "user", content: "先看方案对比", timestamp: 2 };

async function setupPlanner(
  tmp: TempWorkbench,
  options: { role?: string; name?: string } = {},
): Promise<{ sessionId: string; worker: BotWorker }> {
  tmp.server.store.registerBot({
    botId: "planner",
    name: options.name ?? "Planner",
    role: options.role ?? "负责拆解与派活999",
    workspaceId: "ws-a",
  });
  const bot = await tmp.server.ensureBotSession("planner");
  assert.ok(bot.sessionId);
  const worker = new BotWorker({
    sessionId: bot.sessionId,
    bridge: tmp.server,
    harness: new FakeHarness(new FakeConversation(bot.sessionId, [SYSTEM, USER])),
  });
  return { sessionId: bot.sessionId, worker };
}

function apiFor(conversationId: string) {
  return { conversationId, now: () => 0 };
}

async function renderSection(worker: BotWorker, conversationId: string): Promise<string | undefined> {
  const section = worker.extension().sections?.find((s) => s.key === BOT_IDENTITY_SECTION_KEY);
  assert.ok(section, "extension must carry the identity section");
  return section.render({ conversationId, shown: {} }, {});
}

describe("PR #11 native identity section", () => {
  it("renders name, profile, workspace and the three layers verbatim, in order", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 本 Bot 约定原文 BBB\n");
      const ui = workbenchUiImplementation(tmp.server);
      await ui.saveLayerConventions({ botId: "planner", layer: "global", content: "- 全局约定原文 GGG\n" }, {});
      await ui.saveLayerConventions({ botId: "planner", layer: "workspace", content: "- 工作区约定原文 WWW\n" }, {});

      const text = await renderSection(worker, sessionId);
      assert.ok(text);
      const order = ["Planner", "负责拆解与派活999", "GGG", "WWW", "BBB"];
      let at = -1;
      for (const needle of order) {
        const idx = text.indexOf(needle);
        assert.ok(idx > at, `${needle} out of order (idx ${idx} after ${at})`);
        at = idx;
      }
      assert.match(text, /\/tmp\/pi-workbench-proj-/, "workspace directory is rendered");
    } finally {
      tmp.cleanup();
    }
  });

  it("reflects UI profile edits and convention saves on the next render (no epoch wait)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 旧约定\n");
      const before = await renderSection(worker, sessionId);
      assert.match(before ?? "", /负责拆解与派活999/);
      assert.match(before ?? "", /旧约定/);

      const ui = workbenchUiImplementation(tmp.server);
      await ui.updateBotProfile({ botId: "planner", profile: "新简介：只负责验收" }, {});
      await ui.saveLayerConventions({ botId: "planner", layer: "bot", content: "- 新约定：先确认\n" }, {});

      const after = await renderSection(worker, sessionId);
      assert.match(after ?? "", /新简介：只负责验收/);
      assert.match(after ?? "", /新约定：先确认/);
      assert.ok(!(after ?? "").includes("旧约定"));
      assert.equal(
        readFileSync(join(tmp.dataDir, "bots", "planner", "conventions.md"), "utf8"),
        "- 新约定：先确认\n",
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("renders nothing for non-primary conversations and propagates bridge failures (host keeps shown text)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      tmp.server.store.registerBot({ botId: "planner2", name: "P2", workspaceId: "ws-a", sessionId: "sess-other" });
      // The harness root is this session's conversation; another id is non-primary.
      assert.equal(await renderSection(worker, "999"), undefined);
      assert.match((await renderSection(worker, sessionId)) ?? "", /Planner/);

      const failing = new BotWorker({
        sessionId,
        bridge: {
          ...tmp.server,
          renderContext: () => Promise.reject(new Error("bridge down")),
        } as never,
        harness: new FakeHarness(new FakeConversation(sessionId, [SYSTEM, USER])),
        primaryConversationId: sessionId,
      });
      await assert.rejects(() => renderSection(failing, sessionId), /bridge down/);
    } finally {
      tmp.cleanup();
    }
  });

  it("returns undefined (never throws) for a non-Bot session, while genuine failures still propagate", async () => {
    const tmp = createTempWorkbench();
    try {
      await setupPlanner(tmp);
      // An ordinary workspace/Coding session: this worker facet loads
      // there too, but no Bot is registered for the session id. The
      // section must render nothing instead of throwing
      // "Unknown bot session" into the host on every request.
      const stranger = new BotWorker({
        sessionId: "sess-not-a-bot",
        bridge: tmp.server,
        harness: new FakeHarness(new FakeConversation("sess-not-a-bot", [SYSTEM, USER])),
        primaryConversationId: "sess-not-a-bot",
      });
      assert.equal(await renderSection(stranger, "sess-not-a-bot"), undefined);
      // A genuine bridge failure on a real Bot session still propagates
      // (host keeps the shown section text) — covered above; here the
      // same worker shape with a failing bridge proves the distinction:
      // only the Unknown-bot-session refusal is swallowed.
      const failingStranger = new BotWorker({
        sessionId: "sess-not-a-bot",
        bridge: {
          ...tmp.server,
          renderContext: () => Promise.reject(new Error("IPC exploded")),
        } as never,
        harness: new FakeHarness(new FakeConversation("sess-not-a-bot", [SYSTEM, USER])),
        primaryConversationId: "sess-not-a-bot",
      });
      await assert.rejects(() => renderSection(failingStranger, "sess-not-a-bot"), /IPC exploded/);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #11 update_bot_profile tool", () => {
  it("changes only name/profile, leaves every convention layer untouched, and applies next request", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      const ui = workbenchUiImplementation(tmp.server);
      await ui.saveLayerConventions({ botId: "planner", layer: "global", content: "- 全局原文\n" }, {});
      await ui.saveLayerConventions({ botId: "planner", layer: "workspace", content: "- 工作区原文\n" }, {});
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 本 Bot 原文\n");
      const files = [
        join(tmp.dataDir, "global", "conventions.md"),
        join(tmp.dataDir, "workspaces", "ws-a", "conventions.md"),
        join(tmp.dataDir, "bots", "planner", "conventions.md"),
      ];
      const before = files.map((path) => readFileSync(path, "utf8"));

      const result = (await callTool(
        worker,
        "update_bot_profile",
        { name: "Planner Prime", profile: "改后简介：负责验收" },
        sessionId,
      )) as { name: string; profile: string };
      assert.equal(result.name, "Planner Prime");
      assert.equal(result.profile, "改后简介：负责验收");
      assert.deepEqual(files.map((path) => readFileSync(path, "utf8")), before, "conventions files untouched");

      const text = await renderSection(worker, sessionId);
      assert.match(text ?? "", /Planner Prime/);
      assert.match(text ?? "", /改后简介：负责验收/);

      // Empty patch refused as a readable `isError` tool result with
      // NO structuredOutput (PR #14 §2 error-path contract); unknown
      // session refused by the bridge.
      const profileTool = worker.extension().tools?.find((t) => t.name === "update_bot_profile");
      assert.ok(profileTool);
      const emptyPatch = await profileTool.execute({}, { conversationId: sessionId }, {});
      assert.equal(emptyPatch.isError, true);
      assert.equal(emptyPatch.structuredOutput, undefined);
      assert.match(JSON.stringify(emptyPatch.output ?? []), /requires a name/);
      await assert.rejects(() => tmp.server.updateBotProfile("sess-nope", { profile: "x" }), /Unknown bot session/);
    } finally {
      tmp.cleanup();
    }
  });

  it("refuses the profile tool outside the primary conversation", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      tmp.server.store.registerBot({ botId: "planner2", name: "P2", workspaceId: "ws-a", sessionId: "sess-other" });
      const tool = worker.extension().tools?.find((t) => t.name === "update_bot_profile");
      assert.ok(tool);
      const refused = await tool.execute({ profile: "x" }, { conversationId: "999" }, {});
      assert.equal(refused.isError, true);
      assert.equal(tmp.server.store.getBot("planner")?.role, "负责拆解与派活999");
      assert.ok(sessionId.length > 0);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #11 beforeRequest host-entry preservation", () => {
  it("does not append a second identity copy nor swallow host section/tool patches", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 本 Bot 约定 BBB\n");
      const hostSystem: SystemMessage = {
        role: "system",
        content: "",
        sections: {
          [BOT_IDENTITY_SECTION_KEY]: "<workbench-identity>\n## Identity\n\n- Name: Planner (host-rendered)\n</workbench-identity>",
          "other-section": "<other-section>\nkeep me\n</other-section>",
        },
        toolsAdded: [
          { name: "mcp__demo__search", description: "demo", parameters: { type: "object", properties: { q: { type: "string" } } } },
        ],
        toolsRemoved: [{ name: "mcp__gone__tool" }],
        timestamp: 5,
      };
      const messages: Message[] = [SYSTEM, hostSystem, USER];
      const out = await worker.beforeRequest({ messages }, apiFor(sessionId), {});
      assert.ok(out);
      const hostKept = out.messages.find(
        (m) => m.role === "system" && (m as SystemMessage).sections?.[BOT_IDENTITY_SECTION_KEY],
      ) as SystemMessage | undefined;
      assert.ok(hostKept, "host system entry preserved");
      assert.deepEqual(hostKept.sections, hostSystem.sections);
      assert.deepEqual(hostKept.toolsAdded, hostSystem.toolsAdded);
      assert.deepEqual(hostKept.toolsRemoved, hostSystem.toolsRemoved);
      // No appended copy of our staticPrefix anywhere (host section already present).
      const systemText = out.messages
        .filter((m) => m.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      assert.ok(!systemText.includes("负责拆解与派活999"), "no duplicate identity append when host section present");
      // Snapshot sits after both leading system messages.
      const snapshotIdx = out.messages.findIndex(
        (m) => typeof m.content === "string" && m.content.startsWith("<memory-snapshot"),
      );
      assert.ok(snapshotIdx >= 2, "snapshot after leading system entries");
    } finally {
      tmp.cleanup();
    }
  });

  it("appends identity+conventions itself when the host rendered no section (headless path)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 本 Bot 约定 BBB\n");
      const out = await worker.beforeRequest({ messages: [SYSTEM, USER] }, apiFor(sessionId), {});
      assert.ok(out);
      const system = out.messages[0];
      assert.equal(system?.role, "system");
      assert.match(String(system?.content), /负责拆解与派活999/);
      assert.match(String(system?.content), /本 Bot 约定 BBB/);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #11 long-context convention re-paste", () => {
  const toolCall = (id: string, ts: number): Message => ({
    role: "assistant",
    content: [{ type: "toolCall", id, name: "memory_search", arguments: { query: "端口镜像" } }],
    timestamp: ts,
  });
  const toolResult = (id: string, ts: number): Message => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "memory_search",
    content: [{ type: "text", text: "hit" }],
    isError: false,
    timestamp: ts,
  });
  const repasteOf = (messages: readonly Message[]): Message | undefined =>
    messages.find((m) => typeof m.content === "string" && m.content.includes("<conventions-repaste>"));

  it("triggers after several consecutive tool steps and lands after trailing results, never between call/result", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 本 Bot 约定 BBB\n");
      const messages: Message[] = [
        SYSTEM,
        USER,
        toolCall("c1", 3),
        toolResult("c1", 4),
        toolCall("c2", 5),
        toolResult("c2", 6),
        toolCall("c3", 7),
        toolResult("c3", 8),
      ];
      assert.equal(countTrailingToolSteps(messages), 3);
      assert.equal(shouldRepasteConventions(messages), true);
      const inputCopy = messages.map((m) => ({ ...m }));
      const out = await worker.beforeRequest({ messages }, apiFor(sessionId), {});
      assert.ok(out);
      assert.deepEqual(messages, inputCopy, "caller messages never mutated/persisted");
      const repaste = repasteOf(out.messages);
      assert.ok(repaste, "re-paste present after 3 tool steps");
      assert.match(String(repaste.content), /本 Bot 约定 BBB/, "re-paste carries the verbatim conventions");
      const roles = out.messages.map((m) => m.role);
      const repasteIdx = out.messages.indexOf(repaste);
      assert.ok(repasteIdx > roles.lastIndexOf("toolResult"), "re-paste after trailing tool results");
      for (const [callId, resultId] of [["c1", "c1"], ["c2", "c2"], ["c3", "c3"]] as const) {
        const callIdx = out.messages.findIndex(
          (m) => m.role === "assistant" && JSON.stringify(m.content).includes(`"id":"${callId}"`),
        );
        const resultIdx = out.messages.findIndex(
          (m) => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === resultId,
        );
        assert.equal(resultIdx, callIdx + 1, `call/result ${callId} adjacency preserved`);
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("triggers on long context and lands immediately before the latest user message", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 本 Bot 约定 BBB\n");
      const longUser: Message = { role: "user", content: `先看这段长材料：${"约".repeat(21_000)}`, timestamp: 9 };
      const messages: Message[] = [SYSTEM, longUser];
      assert.equal(shouldRepasteConventions(messages), true);
      const out = await worker.beforeRequest({ messages }, apiFor(sessionId), {});
      assert.ok(out);
      const repaste = repasteOf(out.messages);
      assert.ok(repaste);
      const after = out.messages[out.messages.indexOf(repaste) + 1];
      assert.equal(after?.role, "user", "re-paste immediately before latest user");
      assert.equal(after?.content, longUser.content);
    } finally {
      tmp.cleanup();
    }
  });

  it("does not re-paste on short requests, and states truncation instead of summarizing long conventions", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupPlanner(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 本 Bot 约定 BBB\n");
      const short = await worker.beforeRequest({ messages: [SYSTEM, USER] }, apiFor(sessionId), {});
      assert.ok(short);
      assert.equal(repasteOf(short.messages), undefined, "no re-paste on a short request");

      const headLine = "- 第一条约定原文 HEADLINE";
      const huge = `${headLine}\n${"长约定行。".repeat(4000)}\n- 末尾哨兵 SHOULD_BE_CUT\n`;
      writeBotFile(tmp.dataDir, "planner", "conventions.md", huge);
      const longUser: Message = { role: "user", content: `材料：${"约".repeat(21_000)}`, timestamp: 9 };
      const out = await worker.beforeRequest({ messages: [SYSTEM, longUser] }, apiFor(sessionId), {});
      assert.ok(out);
      const repaste = repasteOf(out.messages);
      assert.ok(repaste);
      assert.match(String(repaste.content), /were truncated/, "truncation is stated, not silently summarized");
      assert.ok(String(repaste.content).includes(headLine), "verbatim prefix kept");
      assert.ok(!String(repaste.content).includes("SHOULD_BE_CUT"), "cut tail absent from the re-paste");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #11 server layered conventions via UI bridge", () => {
  it("writes each layer to its canonical path and reads all three back", async () => {
    const tmp = createTempWorkbench();
    try {
      await setupPlanner(tmp);
      const ui = workbenchUiImplementation(tmp.server);
      const g = (await ui.saveLayerConventions({ botId: "planner", layer: "global", content: "- 全局 G\n" }, {})) as {
        layer: string;
        workspaceId: string;
      };
      assert.equal(g.layer, "global");
      assert.equal(g.workspaceId, "ws-a");
      assert.equal(readFileSync(join(tmp.dataDir, "global", "conventions.md"), "utf8"), "- 全局 G\n");
      await ui.saveLayerConventions({ botId: "planner", layer: "workspace", content: "- 工作区 W\n" }, {});
      assert.equal(
        readFileSync(join(tmp.dataDir, "workspaces", "ws-a", "conventions.md"), "utf8"),
        "- 工作区 W\n",
      );
      await ui.saveLayerConventions({ botId: "planner", layer: "bot", content: "- 本机 B\n" }, {});
      const all = (await ui.readLayeredConventions({ botId: "planner" }, {})) as {
        global: string;
        workspace: string;
        bot: string;
        workspaceId: string;
      };
      assert.deepEqual(
        { global: all.global, workspace: all.workspace, bot: all.bot, workspaceId: all.workspaceId },
        { global: "- 全局 G\n", workspace: "- 工作区 W\n", bot: "- 本机 B\n", workspaceId: "ws-a" },
      );
      await assert.rejects(
        () => ui.saveLayerConventions({ botId: "planner", layer: "nope", content: "x" }, {}),
        /Unknown conventions layer/,
      );
    } finally {
      tmp.cleanup();
    }
  });
});
