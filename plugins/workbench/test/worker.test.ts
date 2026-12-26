import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BOT_PROFILE_TOOL_NAMES,
  DELEGATION_TOOL_NAMES,
  MEMORY_TOOL_NAMES,
  WorkbenchBridgeContract,
} from "../contract.ts";
import {
  HarnessPlugins,
  SessionHarness,
  WorkerRuntime,
  type CompactionHooks,
  type GenerationHooks,
  type HookApi,
  type Message,
  type RunEndApi,
} from "../host.ts";
import { createServerFacet } from "../server.ts";
import { BotWorker, BotSessionObject } from "../worker.ts";
import workerFacet from "../worker.ts";
import {
  FakeConversation,
  FakeFacetHost,
  FakeFacetSelf,
  FakeHarness,
  callTool,
  createTempWorkbench,
  extensionTool,
  openSeedMemory,
  writeBotFile,
  type TempWorkbench,
} from "./helpers.ts";

const pluginDir = fileURLToPath(new URL("../", import.meta.url));

const SYSTEM: Message = { role: "system", content: "You are Planner.", timestamp: 1 };
const USER: Message = { role: "user", content: "先看方案对比，再决定端口镜像怎么做", timestamp: 2 };

function handlersOf(worker: BotWorker) {
  const ext = worker.extension();
  const gen = ext.hooks?.find((entry) => entry.task === "pi.generation")?.handlers as GenerationHooks;
  const comp = ext.hooks?.find((entry) => entry.task === "pi.compaction")?.handlers as CompactionHooks;
  assert.ok(gen && comp, "extension must register generation and compaction hooks");
  return { ext, gen, comp };
}

function apiFor(sessionId: string): HookApi & RunEndApi {
  return { conversationId: sessionId, now: () => 0 };
}

async function requestWith(worker: BotWorker, conversation: FakeConversation, sessionId: string) {
  const { gen } = handlersOf(worker);
  const result = await gen.beforeRequest({ messages: conversation.active }, apiFor(sessionId), {});
  assert.ok(result, "beforeRequest must return { messages }");
  assert.deepEqual(Object.keys(result), ["messages"]);
  return [...result.messages];
}

function snapshotOf(request: Message[]): Message {
  const found = request.find(
    (message) => typeof message.content === "string" && message.content.startsWith("<memory-snapshot"),
  );
  assert.ok(found, "request must carry a memory snapshot message");
  return found;
}

function joined(request: Message[]): string {
  return request
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
    .join("\n");
}

/** Seed conventions + one event/episode/cognition, then build a wired worker. */
async function setupPlanner(tmp: TempWorkbench) {
  tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a" });
  const bot = await tmp.server.ensureBotSession("planner");
  assert.ok(bot.sessionId);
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

  const conversation = new FakeConversation(bot.sessionId, [SYSTEM, USER]);
  const harness = new FakeHarness(conversation);
  const worker = new BotWorker({ sessionId: bot.sessionId, bridge: tmp.server, harness });
  return { bot, sessionId: bot.sessionId, conversation, harness, worker, eventId: event.id };
}

describe("beforeRequest memory injection", () => {
  it("injects prefix + snapshot + delta into the request only, never the transcript", async () => {
    const tmp = createTempWorkbench();
    try {
      const { conversation, worker, sessionId, eventId } = await setupPlanner(tmp);
      const before = conversation.transcript.map((message) => ({ ...message }));
      const startedAt = Date.now();

      const first = await requestWith(worker, conversation, sessionId);
      assert.match(joined(first), /方案没经我确认之前/);
      const snapshot = snapshotOf(first);
      assert.match(String(snapshot.content), /用户倾向先看方案对比/);
      assert.match(String(snapshot.content), /方案讨论/);
      assert.equal(typeof snapshot.timestamp, "number");
      assert.ok(snapshot.timestamp >= startedAt - 1000, "injected snapshot carries a fresh timestamp");
      assert.deepEqual(conversation.transcript, before, "injection must not be written to the transcript");
      assert.ok(!joined(conversation.transcript).includes("<memory-snapshot"));

      const second = await requestWith(worker, conversation, sessionId);
      assert.deepEqual(second[0]?.content, first[0]?.content, "staticPrefix must be byte-identical within an epoch");
      assert.equal(snapshotOf(second).content, snapshot.content, "epochSnapshot must be byte-identical");
      assert.deepEqual(conversation.transcript, before);

      // Cognition rewritten mid-epoch: only the delta tail moves.
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.rewriteCognition(`# 认知\n\n- 用户已经确认方案 [#e${eventId}]\n`);
      seed.close();

      const third = await requestWith(worker, conversation, sessionId);
      assert.deepEqual(third[0]?.content, first[0]?.content);
      assert.equal(snapshotOf(third).content, snapshot.content);
      const delta = third.find(
        (message) => typeof message.content === "string" && message.content.includes("<memory-delta>"),
      );
      assert.ok(delta, "mid-epoch cognition rewrite must surface as a delta tail");
      assert.match(String(delta.content), /用户已经确认方案/);
      assert.equal(typeof delta.timestamp, "number");
      assert.ok(third.indexOf(delta) < third.length - 1, "delta tail must sit before the latest message");
      assert.deepEqual(conversation.transcript, before);
    } finally {
      tmp.cleanup();
    }
  });

  it("returns undefined (request unchanged) when the bridge fails", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupPlanner(tmp);
      const failing = new BotWorker({
        sessionId,
        bridge: {
          async renderContext(): Promise<never> {
            throw new Error("bridge down");
          },
          resolveBot: () => Promise.reject(new Error("unused")),
          botSession: () => Promise.reject(new Error("unused")),
          memoryTool: () => Promise.reject(new Error("unused")),
          evaluateSteward: () => Promise.reject(new Error("unused")),
          claimStewardOperation: () => Promise.reject(new Error("unused")),
          markStewardOperationExecuted: () => Promise.reject(new Error("unused")),
          releaseStewardOperation: () => Promise.reject(new Error("unused")),
          completeCompaction: () => Promise.reject(new Error("unused")),
          completeRollover: () => Promise.reject(new Error("unused")),
          delegateToAgent: () => Promise.reject(new Error("unused")),
          checkDelegation: () => Promise.reject(new Error("unused")),
          cancelDelegation: () => Promise.reject(new Error("unused")),
          archiveDelegation: () => Promise.reject(new Error("unused")),
          updateBotProfile: () => Promise.reject(new Error("unused")),
          captureEvents: () => Promise.reject(new Error("unused")),
          reportContextUsage: () => Promise.reject(new Error("unused")),
          checkToolProhibition: () => Promise.reject(new Error("unused")),
        },
        harness: new FakeHarness(new FakeConversation(sessionId, [SYSTEM, USER])),
      });
      const { gen } = handlersOf(failing);
      const result = await gen.beforeRequest({ messages: [SYSTEM, USER] }, apiFor(sessionId), {});
      assert.equal(result, undefined);
    } finally {
      tmp.cleanup();
    }
  });

  it("never inserts <memory-delta> between an assistant tool call and its tool results", async () => {
    const tmp = createTempWorkbench();
    try {
      const { worker, sessionId, eventId } = await setupPlanner(tmp);
      const assistantCall: Message = {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "memory_search", arguments: { query: "端口镜像" } }],
        timestamp: 3,
      };
      const toolResult = (id: string, ts: number): Message => ({
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "memory_search",
        content: [{ type: "text", text: `hit-${id}` }],
        isError: false,
        timestamp: ts,
      });

      // Warm the epoch cache, then rewrite cognition so a delta appears.
      await worker.beforeRequest({ messages: [SYSTEM, USER] }, apiFor(sessionId), {});
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.rewriteCognition(`# 认知\n\n- 用户已经确认方案 [#e${eventId}]\n`);
      seed.close();

      const single = [SYSTEM, USER, assistantCall, toolResult("a", 4)];
      const out = await worker.beforeRequest({ messages: single }, apiFor(sessionId), {});
      assert.ok(out);
      const roles = out.messages.map((message) => message.role);
      const deltaIndex = out.messages.findIndex(
        (message) => typeof message.content === "string" && message.content.includes("<memory-delta>"),
      );
      assert.ok(deltaIndex >= 0, "delta must be present");
      const assistantIndex = roles.indexOf("assistant");
      const resultIndex = roles.indexOf("toolResult");
      assert.ok(assistantIndex >= 0 && resultIndex === assistantIndex + 1, "tool call/result adjacency preserved");
      assert.ok(deltaIndex > resultIndex, "delta must land after the trailing toolResult, not between call and result");

      const multi = [SYSTEM, USER, assistantCall, toolResult("a", 4), toolResult("b", 5)];
      const out2 = await worker.beforeRequest({ messages: multi }, apiFor(sessionId), {});
      assert.ok(out2);
      const roles2 = out2.messages.map((message) => message.role);
      const delta2 = out2.messages.findIndex(
        (message) => typeof message.content === "string" && message.content.includes("<memory-delta>"),
      );
      assert.ok(delta2 > roles2.lastIndexOf("toolResult"), "delta must follow every trailing toolResult");
      assert.equal(roles2.filter((role) => role === "toolResult").length, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("handles array-shaped system.content without corrupting or mutating the caller's array", async () => {
    const tmp = createTempWorkbench();
    try {
      const { worker, sessionId } = await setupPlanner(tmp);
      const blocks: Array<{ type: "text"; text: string }> = [{ type: "text", text: "SYS" }];
      const system: Message = { role: "system", content: blocks, timestamp: 1 };
      const result = await worker.beforeRequest({ messages: [system, USER] }, apiFor(sessionId), {});
      assert.ok(result);
      const outSystem = result.messages[0];
      assert.ok(outSystem);
      assert.equal(outSystem.role, "system");
      assert.ok(Array.isArray(outSystem.content), "array system content must stay an array");
      const outBlocks = outSystem.content as Array<{ type: string; text?: string }>;
      assert.equal(outBlocks.length, 2);
      assert.deepEqual(outBlocks[0], { type: "text", text: "SYS" });
      assert.equal(outBlocks[1]?.type, "text");
      assert.match(outBlocks[1]?.text ?? "", /## Identity/);
      assert.ok(!joined(result.messages).includes("[object Object]"));
      assert.equal(blocks.length, 1, "caller's array must not be mutated");
      assert.deepEqual(blocks[0], { type: "text", text: "SYS" });
      assert.notEqual(outBlocks, blocks, "returned content array must be a copy");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("memory tool registration and scoping", () => {
  it("registers the 4 read-only tools + memory_bookmark + delegation tools as extension tools scoped by session", async () => {
    const tmp = createTempWorkbench();
    try {
      const { worker, sessionId, eventId } = await setupPlanner(tmp);
      const tools = worker.extension().tools ?? [];
      assert.deepEqual(tools.map((tool) => tool.name), [
        ...MEMORY_TOOL_NAMES,
        ...DELEGATION_TOOL_NAMES,
        ...BOT_PROFILE_TOOL_NAMES,
      ]);
      assert.deepEqual(tools.map((tool) => tool.name), [
        "memory_search",
        "memory_read",
        "memory_episodes",
        "memory_query",
        "memory_bookmark",
        "delegate_to_agent",
        "check_delegation",
        "cancel_delegation",
        "archive_delegation",
        "update_bot_profile",
      ]);
      for (const tool of tools) {
        assert.equal(tool.parameters.type, "object");
        assert.ok(tool.description.length > 0);
        // Explicit schemas: declared properties with types/descriptions
        // and a required list, never an arbitrary open object.
        const properties = tool.parameters.properties ?? {};
        assert.ok(Object.keys(properties).length > 0, `${tool.name} must declare properties`);
        for (const [prop, schema] of Object.entries(properties)) {
          assert.equal(typeof (schema as { type?: unknown }).type, "string", `${tool.name}.${prop} needs a type`);
          assert.equal(
            typeof (schema as { description?: unknown }).description,
            "string",
            `${tool.name}.${prop} needs a description`,
          );
        }
        assert.ok(Array.isArray(tool.parameters.required), `${tool.name} must declare required`);
      }
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      assert.deepEqual(byName.get("memory_search")?.parameters.required, ["query"]);
      assert.deepEqual(byName.get("memory_query")?.parameters.required, ["sql"]);
      assert.deepEqual(byName.get("memory_bookmark")?.parameters.required, ["note"]);
      assert.deepEqual(byName.get("delegate_to_agent")?.parameters.required, ["role", "brief"]);
      assert.deepEqual(byName.get("cancel_delegation")?.parameters.required, ["execId"]);
      assert.deepEqual(
        Object.keys(byName.get("update_bot_profile")?.parameters.properties ?? {}).sort(),
        ["name", "profile"],
      );

      const hits = (await callTool(worker, "memory_search", { query: "端口镜像验收" }, sessionId)) as Array<{
        snippet: string;
      }>;
      assert.ok(hits.some((hit) => hit.snippet.includes("端口镜像验收口径")));

      const window = (await callTool(worker, "memory_read", { event_id: eventId }, sessionId)) as {
        events: Array<{ id: number }>;
      };
      assert.ok(window.events.some((event) => event.id === eventId));

      const episodes = (await callTool(worker, "memory_episodes", {}, sessionId)) as Array<{ title: string }>;
      assert.ok(episodes.some((episode) => episode.title === "方案讨论"));

      const queried = (await callTool(
        worker,
        "memory_query",
        { sql: "SELECT content FROM events" },
        sessionId,
      )) as { rows: Array<Record<string, unknown>> };
      assert.ok(queried.rows.some((row) => String(row.content).includes("端口镜像验收口径")));
    } finally {
      tmp.cleanup();
    }
  });

  it("scopes reads to the Bot and its bound workspace; bookmark appends via the server only", async () => {
    const tmp = createTempWorkbench();
    try {
      const { worker, sessionId } = await setupPlanner(tmp);

      tmp.server.store.registerBot({ botId: "reviewer", name: "Reviewer", workspaceId: "ws-a" });
      const reviewerBot = await tmp.server.ensureBotSession("reviewer");
      assert.ok(reviewerBot.sessionId);
      const reviewerWorker = new BotWorker({
        sessionId: reviewerBot.sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(new FakeConversation(reviewerBot.sessionId, [SYSTEM, USER])),
      });

      tmp.server.store.registerWorkspace({ workspaceId: "ws-b", name: "B", dir: tmp.projectDir });
      tmp.server.store.registerBot({ botId: "outsider", name: "Outsider", workspaceId: "ws-b" });
      const outsiderBot = await tmp.server.ensureBotSession("outsider");
      assert.ok(outsiderBot.sessionId);
      const outsiderWorker = new BotWorker({
        sessionId: outsiderBot.sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(new FakeConversation(outsiderBot.sessionId, [SYSTEM, USER])),
      });

      // Server reverse-resolves ownership by session id.
      assert.deepEqual(await tmp.server.resolveBot(sessionId), {
        botId: "planner",
        workspaceId: "ws-a",
        sessionId,
      });
      await assert.rejects(() => tmp.server.resolveBot("sess-nope"), /Unknown bot session/);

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
      const plannerHits = (await callTool(worker, "memory_search", { query: "蓝莓验收口径" }, sessionId)) as Array<{
        snippet: string;
      }>;
      assert.ok(plannerHits.some((hit) => hit.snippet.includes("蓝莓验收口径")));
      const outsiderHits = (await callTool(
        outsiderWorker,
        "memory_search",
        { query: "蓝莓验收口径" },
        outsiderBot.sessionId,
      )) as Array<{ snippet: string }>;
      assert.ok(!outsiderHits.some((hit) => hit.snippet.includes("蓝莓验收口径")), "ws-b Bot must not see ws-a rows");

      // memory_bookmark appends through the server sole writer, scoped to planner.
      const bookmark = (await callTool(
        worker,
        "memory_bookmark",
        { note: "记住蓝莓松饼验收口径 zzbookmarkuniq", event_id: wsEvent.id },
        sessionId,
      )) as { bookmarkEventId: number };
      assert.ok(Number.isInteger(bookmark.bookmarkEventId) && bookmark.bookmarkEventId > 0);

      const readBack = (await callTool(
        worker,
        "memory_read",
        { event_id: bookmark.bookmarkEventId },
        sessionId,
      )) as { events: Array<{ kind: string; content: string }> };
      assert.ok(
        readBack.events.some((event) => event.kind === "bookmark" && event.content.includes("zzbookmarkuniq")),
      );

      const reviewerHits = (await callTool(
        reviewerWorker,
        "memory_search",
        { query: "蓝莓松饼验收" },
        reviewerBot.sessionId,
      )) as Array<{ snippet: string }>;
      assert.ok(!reviewerHits.some((hit) => hit.snippet.includes("zzbookmarkuniq")), "bookmark must stay bot-private");

      // PR #14 §2: a real failure is a readable `isError` result with
      // no structuredOutput (never a schema violation, never a throw
      // through the tool boundary).
      const bookmarkTool = worker.extension().tools?.find((t) => t.name === "memory_bookmark");
      assert.ok(bookmarkTool);
      const emptyBookmark = await bookmarkTool.execute({ note: "  " }, { conversationId: sessionId }, {});
      assert.equal(emptyBookmark.isError, true);
      assert.equal(emptyBookmark.structuredOutput, undefined);
      assert.match(JSON.stringify(emptyBookmark.output ?? []), /non-empty note/);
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
});

describe("worker facet wiring (real chord shape)", () => {
  it("separate server/worker hosts: sync contribute during setup, bridge only through the contract, end-to-end", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, conversation, harness } = await setupPlanner(tmp);

      // SERVER host (separate instance): its facet serves the bridge contract.
      const serverHost = new FakeFacetHost();
      createServerFacet(() => tmp.server).setup(serverHost, new FakeFacetSelf());
      const bridgeFactory = serverHost.factoryFor(WorkbenchBridgeContract);
      const bridgeImplementation = bridgeFactory(
        { session: sessionId },
        undefined,
        {},
        undefined,
      ) as Record<string, (args: any, context: any) => Promise<unknown>>;

      // WORKER host (separate instance): part self carries this session's
      // registries and reaches the server ONLY via the contract reference.
      const partSelf = new FakeFacetSelf();
      partSelf.contribute(SessionHarness, { durable: harness });
      partSelf.contribute(WorkerRuntime, { session: sessionId });
      partSelf.contractImplementations.set("lihui.workbench.bridge", bridgeImplementation);
      const workerHost = new FakeFacetHost();

      // Strict real FacetSelf: contribute ONLY — no registry() on it.
      const strictFacetSelf = { contribute: () => {} };
      assert.equal("registry" in strictFacetSelf, false);

      const beforeCount = partSelf.contributions.filter((c) => c.registry === HarnessPlugins).length;
      assert.equal(beforeCount, 0);
      // Synchronous: setup serves the local object; activating it (what the
      // host does when the object goes live) contributes immediately.
      workerFacet.setup(workerHost, strictFacetSelf);
      const objectFactory = workerHost.factoryFor(BotSessionObject);
      objectFactory({}, partSelf);
      const contributions = partSelf.contributions.filter((c) => c.registry === HarnessPlugins);
      assert.equal(contributions.length, 1, "contribution must land synchronously with setup activation");

      const extensions = contributions[0]?.value as Array<{
        name: string;
        hooks?: Array<{ task: string; handlers: GenerationHooks & CompactionHooks }>;
        tools?: Array<{ name: string }>;
      }>;
      assert.equal(extensions.length, 1);
      assert.deepEqual(
        extensions[0]?.hooks?.map((entry) => entry.task),
        ["pi.generation", "pi.compaction", "pi.tool"],
      );
      assert.deepEqual(
        extensions[0]?.tools?.map((tool) => tool.name),
        [...MEMORY_TOOL_NAMES, ...DELEGATION_TOOL_NAMES, ...BOT_PROFILE_TOOL_NAMES],
      );

      // End-to-end across the contract boundary: beforeRequest injects via
      // the server implementation, a tool round-trips, and a pending
      // rollover executes through onRunEnd — all over the contract client.
      const gen = extensions[0]?.hooks?.[0]?.handlers;
      assert.ok(gen);
      const result = await gen.beforeRequest({ messages: conversation.active }, apiFor(sessionId), {});
      assert.ok(result);
      assert.match(joined([...result.messages]), /<memory-snapshot/);

      const search = extensions[0]?.tools?.find((tool) => tool.name === "memory_search") as
        | { execute: (args: any, api: any, ctx: any) => Promise<any> }
        | undefined;
      assert.ok(search);
      const toolResult = await search.execute({ query: "端口镜像" }, apiFor(sessionId), {});
      assert.ok(Array.isArray(toolResult.structuredOutput), "tool must round-trip through the contract");

      tmp.server.requestBotRollover("planner", "manual");
      gen.onRunEnd({ kind: "answered", taskId: "run-contract-1" }, apiFor(sessionId), {});
      await waitForCondition(() => conversation.resetCalls.length === 1);
      assert.equal((await tmp.server.botSession(sessionId)).part, 2, "steward rollover executed across the contract");
    } finally {
      tmp.cleanup();
    }
  });
});

async function waitForCondition(done: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!done()) {
    if (Date.now() - started > timeoutMs) assert.fail("waitForCondition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("conversationId vs sessionId (QA MF2) and beforeCompact scoping (QA MF6)", () => {
  async function setupMixedIds(tmp: TempWorkbench) {
    tmp.server.store.registerBot({
      botId: "planner",
      name: "Planner",
      workspaceId: "ws-a",
      sessionId: "sess_abc123",
    });
    const bot = await tmp.server.ensureBotSession("planner");
    assert.equal(bot.sessionId, "sess_abc123");
    writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 方案没经我确认之前，不要派 Agent 去改代码。\n");
    const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
    const event = seed.append({ actor: "user", kind: "message", content: "先看方案对比：端口镜像验收口径" });
    seed.rewriteCognition(`# 认知\n\n- 用户倾向先看方案对比 [#e${event.id}]\n`);
    seed.close();
    // Durable conversation id "2" (decimal) — NOT the Pi Roam sessionId.
    const conversation = new FakeConversation("2", [SYSTEM, USER]);
    const harness = new FakeHarness(conversation);
    const worker = new BotWorker({
      sessionId: "sess_abc123",
      bridge: tmp.server,
      harness,
      getContextTokens: () => 10,
    });
    return { conversation, harness, worker };
  }

  it("hooks and tools resolve the Bot by bound sessionId while api.conversationId is \"2\"", async () => {
    const tmp = createTempWorkbench();
    try {
      const { conversation, worker } = await setupMixedIds(tmp);
      const api2: HookApi & RunEndApi = { conversationId: "2", now: () => 0 };
      const { gen, comp } = handlersOf(worker);

      const request = await gen.beforeRequest({ messages: conversation.active }, api2, {});
      assert.ok(request, "primary conversation \"2\" must inject for bot sess_abc123");
      assert.match(joined([...request.messages]), /<memory-snapshot/);

      const toolResult = await extensionTool(worker, "memory_search").execute({ query: "方案对比" }, api2, {});
      assert.equal(toolResult.isError, undefined);
      assert.ok(Array.isArray(toolResult.structuredOutput));

      // Not inside a steward compaction: declines (Bot resolution itself is
      // proven by beforeRequest/tools/onRunEnd in this same test).
      assert.equal(await comp.beforeCompact({}, api2, {}), undefined);

      tmp.server.requestBotRollover("planner", "manual");
      gen.onRunEnd({ kind: "answered", taskId: "run-mixed-1" }, api2, {});
      await worker.whenIdle();
      assert.equal(conversation.resetCalls.length, 1, "onRunEnd on primary conversation executes pending rollover");
      assert.equal((await tmp.server.botSession("sess_abc123")).part, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("ignores hooks and tools from non-primary conversations", async () => {
    const tmp = createTempWorkbench();
    try {
      const { conversation, worker } = await setupMixedIds(tmp);
      const aux: HookApi & RunEndApi = { conversationId: "7", now: () => 0 };
      const { gen, comp } = handlersOf(worker);

      assert.equal(await gen.beforeRequest({ messages: conversation.active }, aux, {}), undefined);

      const toolResult = await extensionTool(worker, "memory_search").execute({ query: "方案对比" }, aux, {});
      assert.equal(toolResult.isError, true, "tools must refuse non-primary conversations");

      assert.equal(await comp.beforeCompact({}, aux, {}), undefined);

      tmp.server.requestBotRollover("planner", "manual");
      gen.onRunEnd({ kind: "answered", taskId: "run-aux-1" }, aux, {});
      await worker.whenIdle();
      assert.equal(conversation.resetCalls.length, 0, "onRunEnd from an auxiliary conversation must not act");
      assert.equal((await tmp.server.botSession("sess_abc123")).pending_rollover, "manual");
    } finally {
      tmp.cleanup();
    }
  });

  it("beforeCompact returns undefined for non-Bot sessions and manual /compact with custom instructions", async () => {
    const tmp = createTempWorkbench();
    try {
      const { worker } = await setupMixedIds(tmp);
      const api2: HookApi & RunEndApi = { conversationId: "2", now: () => 0 };
      const { comp } = handlersOf(worker);

      // Manual /compact with caller-supplied custom instructions: not the
      // steward's compaction, so Durable's default summary must win.
      assert.equal(await comp.beforeCompact({ instructions: "请按我的大纲总结" }, api2, {}), undefined);
      // Manual /compact with NO custom instructions declines too: only a
      // steward compaction this worker itself is executing gets our summary.
      assert.equal(await comp.beforeCompact({ instructions: undefined }, api2, {}), undefined);

      // A session that is not a registered Bot at all.
      const stranger = new BotWorker({
        sessionId: "sess_unknown",
        bridge: tmp.server,
        harness: new FakeHarness(new FakeConversation("2", [SYSTEM, USER])),
      });
      const strangerComp = handlersOf(stranger).comp;
      assert.equal(await strangerComp.beforeCompact({}, api2, {}), undefined);
      assert.equal(await strangerComp.beforeCompact({ instructions: "请按我的大纲总结" }, api2, {}), undefined);
    } finally {
      tmp.cleanup();
    }
  });
});
