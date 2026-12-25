import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MEMORY_TOOL_NAMES, type MemoryToolResult } from "../contract.ts";
import type { FacetHost, RequestMessage } from "../host.ts";
import { BotWorker } from "../worker.ts";
import workerFacet from "../worker.ts";
import {
  FakeConversation,
  FakeToolRegistry,
  createTempWorkbench,
  openSeedMemory,
  writeBotFile,
  type TempWorkbench,
} from "./helpers.ts";

const pluginDir = fileURLToPath(new URL("../", import.meta.url));

const TRANSCRIPT: RequestMessage[] = [
  { role: "system", content: "You are Planner." },
  { role: "user", content: "先看方案对比，再决定端口镜像怎么做" },
];

function snapshotOf(request: RequestMessage[]): RequestMessage {
  const found = request.find((message) => message.content.startsWith("<memory-snapshot"));
  assert.ok(found, "request must carry a memory snapshot message");
  return found;
}

function joined(request: RequestMessage[]): string {
  return request.map((message) => message.content).join("\n");
}

/** Seed conventions + one event/episode/cognition, then build a wired worker. */
async function setupPlanner(tmp: TempWorkbench) {
  tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a" });
  const bot = await tmp.server.ensureBotSession("planner");
  writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 方案没经我确认之前，不要派 Agent 去改代码。\n");

  const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
  const event = seed.append({
    actor: "user",
    kind: "message",
    content: "先看方案对比：端口镜像验收口径",
  });
  seed.createEpisode({
    kind: "chat_segment",
    title: "方案讨论",
    summary: "比较两种端口镜像方案",
    startEventId: event.id,
    endEventId: event.id,
  });
  seed.rewriteCognition(`# 认知\n\n- 用户倾向先看方案对比 [#e${event.id}]\n`);
  seed.close();

  const conversation = new FakeConversation(TRANSCRIPT);
  const tools = new FakeToolRegistry();
  const worker = new BotWorker({
    botId: "planner",
    workspaceId: "ws-a",
    bridge: tmp.server,
    conversation,
    tools,
  });
  worker.registerMemoryTools();
  conversation.hooks = worker.hooks();
  return { bot, conversation, tools, worker, eventId: event.id };
}

describe("beforeRequest memory injection", () => {
  it("injects prefix + snapshot + delta into the request only, never the transcript", async () => {
    const tmp = createTempWorkbench();
    try {
      const { conversation, eventId } = await setupPlanner(tmp);
      const before = conversation.transcript.map((message) => ({ ...message }));

      const first = await conversation.nextRequest();
      assert.match(joined(first), /方案没经我确认之前/);
      assert.match(snapshotOf(first).content, /用户倾向先看方案对比/);
      assert.match(snapshotOf(first).content, /方案讨论/);
      assert.deepEqual(conversation.transcript, before, "injection must not be written to the transcript");
      assert.ok(!joined(conversation.transcript).includes("<memory-snapshot"));

      const second = await conversation.nextRequest();
      assert.equal(second[0]?.content, first[0]?.content, "staticPrefix must be byte-identical within an epoch");
      assert.equal(snapshotOf(second).content, snapshotOf(first).content, "epochSnapshot must be byte-identical");
      assert.deepEqual(conversation.transcript, before);

      // Cognition rewritten mid-epoch: only the delta tail moves.
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.rewriteCognition(`# 认知\n\n- 用户已经确认方案 [#e${eventId}]\n`);
      seed.close();

      const third = await conversation.nextRequest();
      assert.equal(third[0]?.content, first[0]?.content);
      assert.equal(snapshotOf(third).content, snapshotOf(first).content);
      const delta = third.find((message) => message.content.includes("<memory-delta>"));
      assert.ok(delta, "mid-epoch cognition rewrite must surface as a delta tail");
      assert.match(delta.content, /用户已经确认方案/);
      const deltaIndex = third.indexOf(delta);
      const lastIndex = third.length - 1;
      assert.ok(deltaIndex < lastIndex, "delta tail must sit before the latest message");
      assert.deepEqual(conversation.transcript, before);
    } finally {
      tmp.cleanup();
    }
  });

  it("returns the request uninjected when the bridge fails", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a" });
      await tmp.server.ensureBotSession("planner");
      const conversation = new FakeConversation(TRANSCRIPT);
      const worker = new BotWorker({
        botId: "planner",
        workspaceId: "ws-a",
        bridge: {
          async renderContext(): Promise<never> {
            throw new Error("bridge down");
          },
          memoryTool: () => Promise.reject(new Error("unused")),
          evaluateSteward: () => Promise.reject(new Error("unused")),
          completeCompaction: () => Promise.reject(new Error("unused")),
          completeRollover: () => Promise.reject(new Error("unused")),
        },
        conversation,
        tools: new FakeToolRegistry(),
      });
      const out = await worker.beforeRequest({ messages: conversation.active });
      assert.deepEqual(out, TRANSCRIPT);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("memory tool registration and scoping", () => {
  it("registers the 4 read-only tools + memory_bookmark bound to (botId, workspaceId)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { tools, eventId } = await setupPlanner(tmp);
      assert.deepEqual(tools.names(), [...MEMORY_TOOL_NAMES]);
      assert.deepEqual(tools.names(), [
        "memory_search",
        "memory_read",
        "memory_episodes",
        "memory_query",
        "memory_bookmark",
      ]);

      const hits = (await tools.execute("memory_search", { query: "端口镜像验收" })) as Array<{
        snippet: string;
      }>;
      assert.ok(hits.some((hit) => hit.snippet.includes("端口镜像验收口径")));

      const window = (await tools.execute("memory_read", { event_id: eventId })) as { events: Array<{ id: number }> };
      assert.ok(window.events.some((event) => event.id === eventId));

      const episodes = (await tools.execute("memory_episodes", {})) as Array<{ title: string }>;
      assert.ok(episodes.some((episode) => episode.title === "方案讨论"));

      const queried = (await tools.execute("memory_query", {
        sql: "SELECT content FROM events",
      })) as { rows: Array<Record<string, unknown>> };
      assert.ok(queried.rows.some((row) => String(row.content).includes("端口镜像验收口径")));
    } finally {
      tmp.cleanup();
    }
  });

  it("scopes reads to the Bot and its bound workspace; bookmark appends via the server only", async () => {
    const tmp = createTempWorkbench();
    try {
      const { tools } = await setupPlanner(tmp);

      tmp.server.store.registerBot({ botId: "reviewer", name: "Reviewer", workspaceId: "ws-a" });
      await tmp.server.ensureBotSession("reviewer");
      const reviewerTools = new FakeToolRegistry();
      new BotWorker({
        botId: "reviewer",
        workspaceId: "ws-a",
        bridge: tmp.server,
        conversation: new FakeConversation(TRANSCRIPT),
        tools: reviewerTools,
      }).registerMemoryTools();

      tmp.server.store.registerWorkspace({ workspaceId: "ws-b", name: "B", dir: tmp.projectDir });
      tmp.server.store.registerBot({ botId: "outsider", name: "Outsider", workspaceId: "ws-b" });
      await tmp.server.ensureBotSession("outsider");
      const outsiderTools = new FakeToolRegistry();
      new BotWorker({
        botId: "outsider",
        workspaceId: "ws-b",
        bridge: tmp.server,
        conversation: new FakeConversation(TRANSCRIPT),
        tools: outsiderTools,
      }).registerMemoryTools();

      // A workspace-scoped event is visible to ws-a's Bot only.
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const wsEvent = seed.append({
        actor: "system",
        kind: "message",
        content: "跨工作区蓝莓验收口径备注",
        scope: "workspace",
        workspaceId: "ws-a",
      });
      seed.close();
      const plannerHits = (await tools.execute("memory_search", { query: "蓝莓验收口径" })) as Array<{
        snippet: string;
      }>;
      assert.ok(plannerHits.some((hit) => hit.snippet.includes("蓝莓验收口径")));
      const outsiderHits = (await outsiderTools.execute("memory_search", { query: "蓝莓验收口径" })) as Array<{
        snippet: string;
      }>;
      assert.ok(!outsiderHits.some((hit) => hit.snippet.includes("蓝莓验收口径")), "ws-b Bot must not see ws-a rows");

      // memory_bookmark appends through the server sole writer, scoped to planner.
      const bookmark = (await tools.execute("memory_bookmark", {
        note: "记住蓝莓松饼验收口径 zzbookmarkuniq",
        event_id: wsEvent.id,
      })) as { bookmarkEventId: number };
      assert.ok(Number.isInteger(bookmark.bookmarkEventId) && bookmark.bookmarkEventId > 0);

      const readBack = (await tools.execute("memory_read", { event_id: bookmark.bookmarkEventId })) as {
        events: Array<{ kind: string; content: string }>;
      };
      assert.ok(
        readBack.events.some(
          (event) => event.kind === "bookmark" && event.content.includes("zzbookmarkuniq"),
        ),
      );

      const reviewerHits = (await reviewerTools.execute("memory_search", { query: "蓝莓松饼验收" })) as Array<{
        snippet: string;
      }>;
      assert.ok(!reviewerHits.some((hit) => hit.snippet.includes("zzbookmarkuniq")), "bookmark must stay bot-private");

      await assert.rejects(() => tools.execute("memory_bookmark", { note: "  " }), /non-empty note/);
    } finally {
      tmp.cleanup();
    }
  });

  it("worker never opens the memory databases itself (sole writer is the server)", () => {
    const workerSource = readFileSync(`${pluginDir}worker.ts`, "utf8");
    assert.ok(!workerSource.includes("node:sqlite"), "worker must not import node:sqlite");
    assert.ok(!workerSource.includes("openMemory"), "worker must not open memory directly");
    assert.ok(!workerSource.includes("openDatabase"), "worker must not open a database directly");
    const serverSource = readFileSync(`${pluginDir}server.ts`, "utf8");
    assert.match(serverSource, /openMemory\(/);
  });

  it("returns typed results through the bridge", async () => {
    const tmp = createTempWorkbench();
    try {
      const { tools } = await setupPlanner(tmp);
      const result = (await tools.execute("memory_episodes", { limit: 5 })) as MemoryToolResult;
      assert.ok(Array.isArray(result));
    } finally {
      tmp.cleanup();
    }
  });
});

describe("worker facet wiring", () => {
  it("registers tools and hooks when the host supplies the PR-4 adapters", async () => {
    const tmp = createTempWorkbench();
    try {
      const { bot } = await setupPlanner(tmp);
      const tools = new FakeToolRegistry();
      const conversation = new FakeConversation(TRANSCRIPT);
      let hookSet: typeof conversation.hooks = null;
      const facetHost = {
        serve: () => {},
        botId: "planner",
        workspaceId: "ws-a",
        sessionId: bot.sessionId ?? "sess-1",
        bridge: tmp.server,
        sessionHarness: { conversation: () => conversation },
        tools,
        registerHooks: (hooks: NonNullable<typeof conversation.hooks>) => {
          hookSet = hooks;
          conversation.hooks = hooks;
        },
      } as unknown as FacetHost;
      workerFacet.setup(facetHost, { contribute: () => {} });
      assert.deepEqual(tools.names(), [...MEMORY_TOOL_NAMES]);
      assert.ok(hookSet);
      const request = await conversation.nextRequest();
      assert.match(joined(request), /<memory-snapshot/);
    } finally {
      tmp.cleanup();
    }
  });
});
