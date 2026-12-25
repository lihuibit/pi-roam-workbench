// PR-12 plugin tests: server-side event capture (idempotent +
// redacted, session-scoped), worker message/tool extraction,
// manual + idle memory loop (segmentation + isolated reflection,
// skipped/failed atomicity), the default one-shot host runner, the
// user-only pending-check approval path end to end, manual
// cognition save, episode timeline reads, and the cognition panel's
// PR-12 controls (approve/dismiss, reflect now, expand, save).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  ChatSegmentModelCaller,
  ReflectionModelCaller,
  ReflectionModelInput,
} from "../../../packages/memory-core/src/index.ts";
import {
  WORKBENCH_BRIDGE_METHODS,
  WORKBENCH_UI_METHODS,
  type CognitionPanelView,
} from "../contract.ts";
import type { GenerationHooks, HookApi, Message, RunEndApi } from "../host.ts";
import { workbenchUiImplementation, workbenchBridgeImplementation, WorkbenchServer } from "../server.ts";
import { CognitionPanel, type UiEnv } from "../ui.ts";
import { descriptorElementFactory, type ElementFactory } from "../web-host.ts";
import { BotWorker, extractCapturableEvents } from "../worker.ts";
import {
  FakeConversation,
  FakeHarness,
  createTempWorkbench,
  openSeedMemory,
  type TempWorkbench,
} from "./helpers.ts";

async function setupBot(
  tmp: TempWorkbench,
  botId = "planner",
  extra: { reflectModel?: string | null } = {},
): Promise<{ sessionId: string }> {
  tmp.server.store.registerBot({
    botId,
    name: botId,
    workspaceId: "ws-a",
    ...(extra.reflectModel !== undefined ? { reflectModel: extra.reflectModel } : {}),
  });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  return { sessionId: bot.sessionId };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("PR-12 event capture (server sole writer)", () => {
  it("appends idempotently by dedupe key, redacts secrets, and scopes by session", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const secret = "sk-proj-1234567890abcdefghijZZZZ";
      const batch = {
        events: [
          {
            actor: "user" as const,
            kind: "message" as const,
            content: `端口镜像验收 zzcap12，密钥 ${secret}`,
            ts: "2026-12-25T00:00:00.000Z",
            dedupeKey: "msg:s:user:1:cap",
          },
          {
            actor: "bot" as const,
            kind: "tool_call" as const,
            content: "memory_search {\"query\":\"端口镜像\"}",
            dedupeKey: "toolcall:call-1",
            meta: { toolName: "memory_search", toolCallId: "call-1" },
          },
          {
            actor: "bot" as const,
            kind: "tool_result" as const,
            content: "命中端口镜像历史 zzcap12",
            dedupeKey: "toolresult:call-1",
            meta: { toolName: "memory_search", toolCallId: "call-1", isError: false },
          },
        ],
      };
      const first = await tmp.server.captureEvents(sessionId, batch);
      assert.equal(first.captured, 3);
      assert.equal(first.duplicates, 0);
      const repeat = await tmp.server.captureEvents(sessionId, batch);
      assert.equal(repeat.captured, 0, "re-send writes nothing new");
      assert.equal(repeat.duplicates, 3);

      // Read back through the Bot's own memory tools on the real DB.
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const window = seed.memory_read({ session_id: sessionId });
        const kinds = window.events.map((event) => event.kind);
        assert.deepEqual(kinds, ["message", "tool_call", "tool_result"]);
        assert.ok(
          !window.events.some((event) => event.content.includes(secret)),
          "secret never entered SQLite verbatim",
        );
        const hits = seed.memory_search({ query: "端口镜像" });
        assert.ok(hits.length >= 2, "captured events are searchable");
      } finally {
        seed.close();
      }

      // The wire dispatch reaches the same implementation.
      const bridge = workbenchBridgeImplementation(tmp.server);
      const captureViaWire = bridge.captureEvents;
      assert.ok(captureViaWire, "bridge implementation serves captureEvents");
      const viaWire = (await captureViaWire(
        { sessionId, input: { events: [{ actor: "user", kind: "message", content: "走电桥 zzcapwire12", dedupeKey: "msg:s:user:2:wire" }] } },
        {},
      )) as { captured: number };
      assert.equal(viaWire.captured, 1);
      assert.deepEqual(Object.keys(bridge).sort(), [...WORKBENCH_BRIDGE_METHODS].sort());

      await assert.rejects(
        () => tmp.server.captureEvents("no-such-session", batch),
        /Unknown bot session/,
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("worker extraction maps user/Bot/tool events and skips system + injected snapshots", () => {
    const drafts = extractCapturableEvents(
      [
        { role: "system", content: "You are Planner. <workbench-identity>", timestamp: 1 },
        { role: "user", content: "<memory-snapshot epoch=\"1\">snapshot</memory-snapshot>", timestamp: 2 },
        { role: "user", content: "先看方案对比 zzextract12", timestamp: 3 },
        {
          role: "assistant",
          content: [
            { type: "text", text: "好的，我先查历史" },
            { type: "toolCall", id: "tc-77", name: "memory_search", arguments: { query: "方案" } },
          ],
          timestamp: 4,
        },
        {
          role: "toolResult",
          toolCallId: "tc-77",
          toolName: "memory_search",
          content: [{ type: "text", text: "命中历史 zzextract12" }],
          isError: false,
          timestamp: 5,
        },
      ] as Message[],
      "sess-x",
    );
    // Tool-call blocks emit in encounter order; assistant text is
    // merged into one message event after the block scan.
    assert.deepEqual(
      drafts.map((d) => [d.actor, d.kind]),
      [
        ["user", "message"],
        ["bot", "tool_call"],
        ["bot", "message"],
        ["bot", "tool_result"],
      ],
    );
    assert.equal(drafts[1]?.dedupeKey, "toolcall:tc-77");
    assert.equal(drafts[3]?.dedupeKey, "toolresult:tc-77");
    assert.equal(drafts[3]?.meta?.toolName, "memory_search");
    assert.match(drafts[1]?.content ?? "", /memory_search/);
    assert.equal(drafts[0]?.ts, new Date(3).toISOString());
  });
});

describe("PR-12 worker capture hooks", () => {
  it("beforeRequest and onRunEnd capture each event exactly once", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, [
        { role: "system", content: "You are Planner.", timestamp: 1 },
        { role: "user", content: "查一下端口镜像历史 zzhook12", timestamp: 1000 },
        {
          role: "assistant",
          content: [
            { type: "text", text: "正在查" },
            { type: "toolCall", id: "tc-hook", name: "memory_search", arguments: { query: "端口镜像" } },
          ],
          timestamp: 2000,
        },
        {
          role: "toolResult",
          toolCallId: "tc-hook",
          toolName: "memory_search",
          content: [{ type: "text", text: "历史命中 zzhook12" }],
          isError: false,
          timestamp: 3000,
        },
      ] as Message[]);
      const worker = new BotWorker({
        sessionId,
        bridge: tmp.server,
        harness: new FakeHarness(conversation),
      });
      const gen = worker.extension().hooks?.find((h) => h.task === "pi.generation")
        ?.handlers as GenerationHooks;
      const api: HookApi & RunEndApi = { conversationId: sessionId, now: () => 0 };

      await gen.beforeRequest({ messages: conversation.active }, api, {});
      await gen.beforeRequest({ messages: conversation.active }, api, {});
      let seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        assert.ok(seed.findEventByDedupeKey("toolcall:tc-hook"), "tool call captured");
        assert.ok(seed.findEventByDedupeKey("toolresult:tc-hook"), "tool result captured");
        const userHits = seed.memory_search({ query: "zzhook12" }).filter((h) => h.kind === "event");
        assert.equal(userHits.length, 2, "repeated beforeRequest did not duplicate (user msg + tool result carry the marker)");
      } finally {
        seed.close();
      }

      // The final Bot reply only appears in the run-end context view.
      conversation.active = [
        ...conversation.active,
        { role: "assistant", content: [{ type: "text", text: "最终结论 zzfinal12" }], timestamp: 4000 } as Message,
      ];
      gen.onRunEnd({ kind: "answered", taskId: "run-final-1" }, api, {});
      await worker.whenIdle();
      gen.onRunEnd({ kind: "answered", taskId: "run-final-1" }, api, {});
      await worker.whenIdle();
      seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const hits = seed.memory_search({ query: "zzfinal12" }).filter((h) => h.kind === "event");
        assert.equal(hits.length, 1, "final reply captured exactly once");
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-12 manual memory loop + approval path", () => {
  it("segments, reflects in isolation, proposes, and approves into conventions (next request sees it)", async () => {
    const userId = { value: 0 };
    const bookmarkId = { value: 0 };
    let reflectCalls = 0;
    let seenInput: ReflectionModelInput | undefined;
    const reflectionModelCaller: ReflectionModelCaller = async (input) => {
      reflectCalls += 1;
      seenInput = input;
      return {
        cognition: `# 认知\n\n- 端口镜像先看方案对比 [#e${userId.value}]\n`,
        pendingChecks: [
          {
            type: "proposal",
            suggestedLayer: "workspace",
            suggestedText: "不要 force push，也不要直推 master。",
            suspicion: "用户明确的硬规矩书签",
            evidenceEventIds: [bookmarkId.value],
          },
          {
            type: "conflict",
            conventionEventId: userId.value,
            conventionExcerpt: "方案没确认前不要派 Agent",
            suspicion: "最近两次直接放行，疑似只针对小修复",
            evidenceEventIds: [userId.value],
          },
        ],
      };
    };
    const segmentModelCaller: ChatSegmentModelCaller = async () => ({
      title: "端口镜像讨论 zzloop12",
      summary: "讨论验收口径并检索了历史",
    });
    const tmp = createTempWorkbench({
      reflectionModelCaller,
      segmentModelCaller,
      clock: () => Date.parse("2026-12-25T01:00:00.000Z"),
    });
    try {
      const { sessionId } = await setupBot(tmp, "planner", { reflectModel: "fast/model" });
      const captured = await tmp.server.captureEvents(sessionId, {
        events: [
          {
            actor: "user",
            kind: "message",
            content: "我们来定端口镜像的验收口径 zzloop12",
            ts: "2026-12-25T00:00:00.000Z",
            dedupeKey: "msg:s:user:1:loop",
          },
          {
            actor: "bot",
            kind: "message",
            content: "好，我先查一下历史再给对比",
            ts: "2026-12-25T00:01:00.000Z",
            dedupeKey: "msg:s:bot:2:loop",
          },
        ],
      });
      userId.value = captured.eventIds[0] ?? 0;
      assert.ok(userId.value > 0);
      const bookmark = (await tmp.server.memoryTool(sessionId, "memory_bookmark", {
        note: "不要 force push，也不要直推 master",
        event_id: userId.value,
      })) as { bookmarkEventId: number };
      bookmarkId.value = bookmark.bookmarkEventId;

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        seed.rewriteCognition(`# 认知\n\n- 初始判断 [#e${userId.value}]\n`);
      } finally {
        seed.close();
      }

      const status = await tmp.server.requestReflection("planner");
      assert.equal(status.status, "succeeded");
      assert.equal(status.reflectModel, "fast/model");
      assert.equal(status.pendingEvents, 0);
      assert.equal(status.pendingEpisodes, 0);
      assert.ok(status.lastEventId >= bookmarkId.value, "cursor advanced past the bookmark");
      assert.equal(reflectCalls, 1);
      assert.equal(seenInput?.bookmarks.length, 1);
      assert.match(seenInput?.conventions ?? "", /Workspace conventions/);

      const panel = await tmp.server.cognitionPanel("planner");
      assert.match(panel.current, /新认知|端口镜像先看方案对比/);
      assert.equal(panel.history.length, 1, "previous cognition archived before rewrite");
      assert.equal(panel.pendingChecks.filter((c) => c.status === "open").length, 2);
      const proposal = panel.pendingChecks.find((c) => c.type === "proposal");
      const conflict = panel.pendingChecks.find((c) => c.type === "conflict");
      assert.ok(proposal && conflict);
      assert.ok(
        (panel.episodes ?? []).some((e) => e.title.includes("端口镜像讨论")),
        "chat segment exists in the timeline data",
      );
      assert.equal(panel.reflectionStatus?.status, "succeeded");

      // Approve the proposal into the workspace layer (tweaked text).
      const ui = workbenchUiImplementation(tmp.server);
      assert.deepEqual(Object.keys(ui).sort(), [...WORKBENCH_UI_METHODS].sort());
      const approved = (await ui.resolvePendingCheck(
        {
          botId: "planner",
          checkId: proposal!.id,
          action: "approve",
          layer: "workspace",
          text: "不要 force push（批准版 zzloop12）",
        },
        {},
      )) as { appended: boolean; check: { status: string } };
      assert.equal(approved.appended, true);
      assert.equal(approved.check.status, "confirmed");
      const workspaceConventions = readFileSync(
        join(tmp.dataDir, "workspaces", "ws-a", "conventions.md"),
        "utf8",
      );
      assert.match(workspaceConventions, new RegExp(`- \\[#e${bookmarkId.value}\\] 不要 force push（批准版 zzloop12）`));

      // The very next Bot request carries the approved convention.
      const rendered = await tmp.server.renderContext(sessionId);
      assert.match(rendered.staticPrefix, /不要 force push（批准版 zzloop12）/);

      // Dismiss the conflict: no conventions change beyond the approval.
      const dismissed = (await ui.resolvePendingCheck(
        { botId: "planner", checkId: conflict!.id, action: "dismiss" },
        {},
      )) as { check: { status: string }; appended: boolean };
      assert.equal(dismissed.check.status, "dismissed");
      assert.equal(dismissed.appended, false);

      // Timeline + raw events through the UI bridge.
      const timeline = (await ui.episodeTimeline({ botId: "planner" }, {})) as {
        episodes: Array<{ id: number; title: string }>;
      };
      const segment = timeline.episodes.find((e) => e.title.includes("端口镜像讨论"));
      assert.ok(segment);
      const eventsView = (await ui.episodeEvents(
        { botId: "planner", episodeId: String(segment!.id) },
        {},
      )) as { events: Array<{ content: string }> };
      assert.ok(eventsView.events.some((e) => e.content.includes("zzloop12")));
      await assert.rejects(
        () => ui.episodeEvents({ botId: "planner", episodeId: "999999" }, {}),
        /Unknown episode/,
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("manual cognition save archives the replaced version through the UI bridge", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const captured = await tmp.server.captureEvents(sessionId, {
        events: [{ actor: "user", kind: "message", content: "手动保存种子 zzsave12", dedupeKey: "msg:s:user:9:save" }],
      });
      const seedId = captured.eventIds[0] ?? 1;
      const ui = workbenchUiImplementation(tmp.server);
      await ui.saveCognition(
        { botId: "planner", content: `# 认知\n\n- 手写版 [#e${seedId}]\n` },
        {},
      );
      const panel = (await ui.cognitionPanel({ botId: "planner" }, {})) as CognitionPanelView;
      assert.match(panel.current, /手写版/);
      assert.equal(panel.history.length, 0, "no prior file existed to archive yet");
      const saved2 = (await ui.saveCognition(
        { botId: "planner", content: `# 认知\n\n- 手写版2 [#e${seedId}]\n` },
        {},
      )) as { panel: CognitionPanelView };
      assert.equal(saved2.panel.history.length, 1, "the replaced version was archived");
      assert.match(saved2.panel.history[0]?.content ?? "", /手写版/);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-12 skipped reflection + idle gating", () => {
  it("records skipped with no host/model: cursor untouched, cognition unchanged, segment kept", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-nohost-"));
    const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-nohost-proj-"));
    const server = new WorkbenchServer({ dataDir });
    try {
      server.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: projectDir });
      server.store.registerBot({
        botId: "planner",
        name: "Planner",
        workspaceId: "ws-a",
        sessionId: "sess-fixed",
        reflectModel: null,
      });
      const seed = openSeedMemory(dataDir, "planner", "ws-a");
      let seedEventId = 1;
      try {
        const e = seed.append({ actor: "user", kind: "message", content: "种子 zznohost12" });
        seedEventId = e.id;
        seed.rewriteCognition(`# 认知\n\n- 原始 [#e${e.id}]\n`);
      } finally {
        seed.close();
      }
      await server.captureEvents("sess-fixed", {
        events: [
          {
            actor: "user",
            kind: "message",
            content: "无模型整理 zznohost12",
            ts: "2026-12-25T00:00:00.000Z",
            dedupeKey: "msg:nohost:1",
          },
        ],
      });
      const status = await server.requestReflection("planner");
      assert.equal(status.status, "skipped");
      assert.match(status.reason, /No reflection model/);
      assert.equal(status.lastEventId, 0, "cursor never advances on skip");
      const panel = await server.cognitionPanel("planner");
      assert.match(panel.current, /原始/, "cognition unchanged on skip");
      assert.ok(
        (panel.episodes ?? []).some((e) => e.kind === "chat_segment"),
        "segmentation still happened (deterministic fallback)",
      );
      assert.ok(seedEventId > 0);
    } finally {
      server.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("idle sweep reflects only past the idle threshold and only with new material", async () => {
    let nowMs = Date.parse("2026-12-25T00:05:00.000Z");
    let calls = 0;
    const anchor = { id: 0 };
    const reflectionModelCaller: ReflectionModelCaller = async (input) => {
      calls += 1;
      const firstId = input.events[0]?.id ?? anchor.id;
      anchor.id = firstId;
      return `# 认知\n\n- 条目 [#e${firstId}]\n`;
    };
    const tmp = createTempWorkbench({
      reflectionModelCaller,
      clock: () => nowMs,
      reflectionIdleMs: 120_000,
      chatSegmentIdleMs: 600_000,
    });
    try {
      const { sessionId } = await setupBot(tmp);
      await tmp.server.captureEvents(sessionId, {
        events: [
          {
            actor: "user",
            kind: "message",
            content: "空闲门槛事件 zzidle12",
            ts: "2026-12-25T00:00:00.000Z",
            dedupeKey: "msg:idle:1",
          },
        ],
      });
      // 5 minutes idle: past the 2-minute reflection threshold,
      // before the 10-minute segment threshold — reflect directly.
      const first = await tmp.server.sweepIdleMemory(nowMs);
      assert.equal(calls, 1);
      assert.equal(first[0]?.status, "succeeded");

      // Nothing new: a second sweep must not call the model again.
      await tmp.server.sweepIdleMemory(nowMs);
      assert.equal(calls, 1, "no new material, no model call");

      // New event 1 minute ago: below the reflection idle threshold.
      nowMs = Date.parse("2026-12-25T00:06:00.000Z");
      await tmp.server.captureEvents(sessionId, {
        events: [
          {
            actor: "user",
            kind: "message",
            content: "刚说的话 zzidle12",
            ts: "2026-12-25T00:05:00.000Z",
            dedupeKey: "msg:idle:2",
          },
        ],
      });
      const gated = await tmp.server.sweepIdleMemory(nowMs);
      assert.equal(calls, 1, "not idle long enough yet");
      assert.equal(gated[0]?.pendingEvents, 1);

      nowMs = Date.parse("2026-12-25T00:10:00.000Z");
      await tmp.server.sweepIdleMemory(nowMs);
      assert.equal(calls, 2, "past the threshold it reflects again");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-12 default one-shot host runner", () => {
  it("runs segmentation + reflection in fresh blank sessions with reflectModel", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 10_000 });
    try {
      const { sessionId } = await setupBot(tmp, "planner", { reflectModel: "fast/model" });
      const captured = await tmp.server.captureEvents(sessionId, {
        events: [
          {
            actor: "user",
            kind: "message",
            content: "宿主一次性会话事件 zzoneshot12",
            ts: "2026-12-25T00:00:00.000Z",
            dedupeKey: "msg:oneshot:1",
          },
        ],
      });
      const eventId = captured.eventIds[0] ?? 1;
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        seed.rewriteCognition(`# 认知\n\n- 初始 [#e${eventId}]\n`);
      } finally {
        seed.close();
      }

      const promise = tmp.server.requestReflection("planner");
      let done = false;
      void promise.finally(() => {
        done = true;
      });
      const answeredSessions = new Set<string>();
      const deadline = Date.now() + 15_000;
      while (!done && Date.now() < deadline) {
        for (const [name, sid] of tmp.fakeHost.sessionsByName) {
          if (!name.startsWith("workbench-reflect-") || answeredSessions.has(sid) || sid === sessionId) continue;
          const control = tmp.fakeHost.controlFor(sid);
          const prompt = control.inputs[0]?.text ?? "";
          if (prompt.length === 0) continue;
          answeredSessions.add(sid);
          control.setAnswerText(
            prompt.startsWith("Summarize one chat segment")
              ? JSON.stringify({ title: "宿主片段标题 zzoneshot12", summary: "宿主生成的摘要" })
              : JSON.stringify({
                  cognition: `# 认知\n\n- 宿主整理 [#e${eventId}]\n`,
                  pendingChecks: [],
                  episodes: [],
                }),
          );
        }
        await sleep(25);
      }
      const status = await promise;
      assert.equal(status.status, "succeeded");
      const reflectCalls = tmp.fakeHost.makeWorkspaceCalls.filter((c) =>
        c.name.startsWith("workbench-reflect-"),
      );
      assert.ok(reflectCalls.length >= 2, "segment + reflection each ran in a blank session");
      assert.ok(
        reflectCalls.every((c) => c.model === "fast/model"),
        "one-shot sessions used the configured reflectModel",
      );
      const panel = await tmp.server.cognitionPanel("planner");
      assert.match(panel.current, /宿主整理/);
      assert.ok((panel.episodes ?? []).some((e) => e.title.includes("宿主片段标题")));
      // The Bot's primary session was never used for reflection.
      assert.ok(!reflectCalls.some((c) => c.name === "planner"));
    } finally {
      tmp.cleanup();
    }
  });
});

// -- Presentational: the sidebar cognition panel's PR-12 controls ----------

interface Descriptor {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
}

function isDescriptor(value: unknown): value is Descriptor {
  return value !== null && typeof value === "object" && "type" in value && "props" in value && "children" in value;
}

function walk(node: unknown, out: Descriptor[] = []): Descriptor[] {
  if (Array.isArray(node)) for (const child of node) walk(child, out);
  else if (isDescriptor(node)) {
    out.push(node);
    for (const child of node.children) walk(child, out);
  }
  return out;
}

function findByProp(node: unknown, key: string): Descriptor[] {
  return walk(node).filter((entry) => key in entry.props);
}

function textOf(node: unknown): string {
  const parts: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (isDescriptor(value)) value.children.forEach(visit);
  };
  visit(node);
  return parts.join(" ");
}

function panelEnv(overrides: Partial<UiEnv> = {}): UiEnv {
  return { h: descriptorElementFactory satisfies ElementFactory, locale: "zh", ...overrides };
}

describe("PR-12 cognition panel controls (presentational)", () => {
  it("approve/dismiss, layer choice, reflect-now, cognition save, and episode expand fire the right callbacks", () => {
    const panel: CognitionPanelView = {
      botId: "planner",
      current: "# 认知\n\n- 当前条目 [#e41]\n",
      history: [],
      pendingChecks: [
        {
          id: "pc_prop",
          scope: "bot",
          type: "proposal",
          suggestedLayer: "workspace",
          suggestedText: "不要 force push。",
          conventionEventId: null,
          conventionExcerpt: "不要 force push。",
          suspicion: "硬规矩书签",
          evidenceEventIds: [41],
          status: "open",
          createdAt: "2026-12-25T00:00:00.000Z",
        },
        {
          id: "pc_conf",
          scope: "bot",
          type: "conflict",
          suggestedLayer: null,
          suggestedText: null,
          conventionEventId: 9,
          conventionExcerpt: "方案没确认前不要派 Agent",
          suspicion: "疑似过时",
          evidenceEventIds: [42],
          status: "open",
          createdAt: "2026-12-25T00:00:00.000Z",
        },
        {
          id: "pc_done",
          scope: "bot",
          type: "conflict",
          conventionEventId: 9,
          conventionExcerpt: "已处理条目 zz",
          suspicion: "已驳回",
          evidenceEventIds: [43],
          status: "dismissed",
          createdAt: "2026-12-25T00:00:00.000Z",
        },
      ],
      episodes: [
        {
          id: 5,
          kind: "chat_segment",
          title: "端口镜像讨论",
          summary: "讨论了验收口径",
          ts: "2026-12-25T01:00:00.000Z",
          startEventId: 41,
          endEventId: 44,
        },
      ],
      reflectionStatus: {
        botId: "planner",
        status: "succeeded",
        reason: "Reflection succeeded",
        lastRunAt: "2026-12-25T01:00:00.000Z",
        lastEventId: 44,
        lastEpisodeId: 5,
        pendingEvents: 0,
        pendingBookmarks: 0,
        pendingEpisodes: 0,
        reflectModel: "fast/model",
      },
    };
    const approved: unknown[] = [];
    const dismissed: unknown[] = [];
    const drafts: unknown[] = [];
    const expanded: unknown[] = [];
    let reflected = 0;
    const saved: unknown[] = [];
    const tree = CognitionPanel(
      {
        panel,
        pendingDrafts: { pc_prop: { layer: "global", text: "不要 force push（改过的）" } },
        expandedEpisodeIds: [5],
        episodeEventsById: {
          5: [
            {
              id: 41,
              ts: "2026-12-25T00:00:00.000Z",
              scope: "bot",
              workspace_id: "ws-a",
              bot_id: "planner",
              session_id: "sess-1",
              actor: "user",
              kind: "message",
              content: "原始事件内容 zzraw12",
              meta_json: "{}",
            },
          ],
        },
      },
      panelEnv({
        onApprovePendingCheck: (botId, checkId, layer, text) => void approved.push([botId, checkId, layer, text]),
        onDismissPendingCheck: (botId, checkId) => void dismissed.push([botId, checkId]),
        onPendingDraft: (botId, checkId, patch) => void drafts.push([botId, checkId, patch]),
        onExpandEpisode: (botId, episodeId) => void expanded.push([botId, episodeId]),
        onRequestReflection: () => {
          reflected += 1;
        },
        onSaveCognition: (botId, content) => void saved.push([botId, content]),
        onCognitionDraft: () => {},
      }),
    );
    const text = textOf(tree);
    assert.match(text, /整理状态/);
    assert.match(text, /整理成功/);
    assert.match(text, /fast\/model/);
    assert.match(text, /阶段时间线/);
    assert.match(text, /端口镜像讨论/);
    assert.match(text, /原始事件内容 zzraw12/, "expanded episode shows raw events");
    assert.match(text, /批准写入约定/);
    assert.match(text, /忽略\/驳回/);
    assert.match(text, /证据来源.*\[#e41\]/);

    const approveButtons = findByProp(tree, "data-pending-approve");
    assert.equal(approveButtons.length, 2, "both open checks can be approved; the dismissed one cannot");
    const propApprove = approveButtons.find((b) => b.props["data-pending-approve"] === "pc_prop");
    assert.ok(propApprove);
    (propApprove.props["onClick"] as () => void)();
    assert.deepEqual(approved, [["planner", "pc_prop", "global", "不要 force push（改过的）"]]);

    const dismissButtons = findByProp(tree, "data-pending-dismiss");
    const confDismiss = dismissButtons.find((b) => b.props["data-pending-dismiss"] === "pc_conf");
    assert.ok(confDismiss);
    (confDismiss.props["onClick"] as () => void)();
    assert.deepEqual(dismissed, [["planner", "pc_conf"]]);

    const layerButton = findByProp(tree, "data-pending-layer").find(
      (b) => b.props["data-pending-layer"] === "pc_prop:workspace",
    );
    assert.ok(layerButton);
    (layerButton.props["onClick"] as () => void)();
    assert.deepEqual(drafts, [["planner", "pc_prop", { layer: "workspace" }]]);

    const expandButtons = findByProp(tree, "data-episode-expand");
    assert.equal(expandButtons.length, 1);
    (expandButtons[0]?.props["onClick"] as () => void)();
    assert.deepEqual(expanded, [["planner", 5]]);

    const reflectButtons = findByProp(tree, "data-reflect-now");
    assert.equal(reflectButtons.length, 1);
    (reflectButtons[0]?.props["onClick"] as () => void)();
    assert.equal(reflected, 1);

    const saveButtons = findByProp(tree, "data-cognition-save");
    assert.equal(saveButtons.length, 1);
    (saveButtons[0]?.props["onClick"] as () => void)();
    assert.deepEqual(saved, [["planner", "# 认知\n\n- 当前条目 [#e41]\n"]]);
    assert.ok(findByProp(tree, "data-cognition-editor").length === 1);
  });
});
