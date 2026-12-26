// PR #18 regression tests:
// §1 deterministic handoff goal/decisions (cognition focus bullets,
//    dedicated user-message/bookmark queries, caller precedence),
// §2 compact proposal textarea (rows=2 + static CSS caps),
// §3 immediate 运行中 on the second 立即整理 click (server + clients),
// §4 conversation-language detection + localized prompts/fallbacks,
// §5 delegation model inheritance / no_model / guidance / snapshot tick.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  BOT_BUILTIN_TOOLS_NOTES,
  MEMORY_CAPABILITY_NOTES,
  buildHandoffPack,
  detectConversationLanguage,
  deterministicSegmentSummary,
  deterministicSegmentTitle,
  type EventRecord,
} from "../../../packages/memory-core/src/index.ts";
import { WorkbenchServer, buildChatSegmentPrompt, buildReflectionPrompt } from "../server.ts";
import {
  WorkbenchApp,
  initialWorkbenchAppModalValues,
  type WorkbenchAppEnv,
  type WorkbenchAppProps,
} from "../app-ui.ts";
import { CognitionPanel } from "../ui.ts";
import type {
  BotHeaderView,
  CognitionPanelView,
  WorkbenchSnapshot,
} from "../contract.ts";
import { descriptorElementFactory } from "../web-host.ts";
import {
  WorkbenchAppWrapper,
  type WebWrapperDeps,
} from "../web-wrappers.ts";
import {
  createTempWorkbench,
  openSeedMemory,
  writeBotFile,
  type TempWorkbench,
} from "./helpers.ts";

// ---------------------------------------------------------------------------
// Descriptor walking (mirrors pr17-live-refresh.test.ts)
// ---------------------------------------------------------------------------

interface Descriptor {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
}

function isDescriptor(value: unknown): value is Descriptor {
  return (
    value !== null &&
    typeof value === "object" &&
    "type" in value &&
    "props" in value &&
    "children" in value
  );
}

function findByData(node: unknown, attr: string, value?: string): Descriptor | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByData(child, attr, value);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isDescriptor(node)) return null;
  if (attr in node.props && (value === undefined || node.props[attr] === value)) return node;
  for (const child of node.children) {
    const found = findByData(child, attr, value);
    if (found !== null) return found;
  }
  return null;
}

function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isDescriptor(node)) return node.children.map(textOf).join("");
  return "";
}

function click(node: Descriptor | null): void {
  assert.ok(node, "expected clickable node");
  const handler = node.props["onClick"];
  assert.equal(typeof handler, "function", "node has onClick");
  (handler as () => void)();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
}

function pluginFile(...parts: string[]): string {
  return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", ...parts), "utf8");
}

// ---------------------------------------------------------------------------
// §1 handoff enrichment
// ---------------------------------------------------------------------------

async function setupBot(
  tmp: TempWorkbench,
  botId = "planner",
  opts: { mainModel?: string | null } = {},
): Promise<{ sessionId: string }> {
  tmp.server.store.registerBot({
    botId,
    name: botId,
    workspaceId: "ws-a",
    ...(opts.mainModel !== undefined ? { mainModel: opts.mainModel } : {}),
  });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  return { sessionId: bot.sessionId };
}

async function switchPack(
  tmp: TempWorkbench,
  sessionId: string,
  extra: Record<string, unknown> = {},
) {
  const decision = await tmp.server.evaluateSteward(sessionId, {
    contextTokens: 10,
    usableTokens: 1000,
    userRequestedSwitch: true,
    ...extra,
  } as never);
  assert.equal(decision.action, "switch", `expected switch, got ${decision.action}: ${decision.reason}`);
  assert.ok(decision.handoffPack, "switch carries a handoff pack");
  return decision.handoffPack;
}

describe("PR #18 §1: handoff goal/decisions enrichment", () => {
  it("30 trailing tool events still fill currentGoal from the latest user message", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.append({ actor: "user", kind: "message", content: "最新用户目标：完成镜像验收三条口径" });
      seed.append({ actor: "user", kind: "message", content: "   " });
      for (let i = 0; i < 30; i += 1) {
        seed.append({
          actor: i % 2 === 0 ? "bot" : "user",
          kind: i % 2 === 0 ? "tool_call" : "tool_result",
          content: `tool noise ${i}`,
        });
      }
      seed.close();

      const pack = await switchPack(tmp, sessionId);
      assert.equal(pack.currentGoal, "最新用户目标：完成镜像验收三条口径");
      assert.deepEqual(pack.keyDecisions, [], "raw user messages are never decisions");
      assert.match(pack.text, /## 关键决定\n- （无）/);
      assert.ok(!pack.text.includes("tool noise"), "tool noise never surfaces as goal/decisions");
    } finally {
      tmp.cleanup();
    }
  });

  it("## Current focus beats the latest user message and caps at 3 bullets", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const ids: number[] = [];
      for (let i = 1; i <= 4; i += 1) {
        ids.push(seed.append({ actor: "user", kind: "message", content: `第 ${i} 条普通消息` }).id);
      }
      seed.append({ actor: "user", kind: "message", content: "最新一条用户消息不应胜出" });
      seed.rewriteCognition(
        [
          "# Cognition",
          "",
          "## Current focus",
          `- 焦点一 [#e${ids[0]}]`,
          `- 焦点二 [#e${ids[1]}]`,
          `- 焦点三 [#e${ids[2]}]`,
          `- 焦点四 [#e${ids[3]}]`,
          "",
          "## Notes",
          "- 别的内容",
          "",
        ].join("\n"),
      );
      seed.close();

      const pack = await switchPack(tmp, sessionId);
      assert.equal(
        pack.currentGoal,
        `焦点一 [#e${ids[0]}]；焦点二 [#e${ids[1]}]；焦点三 [#e${ids[2]}]`,
      );
      assert.ok(!pack.currentGoal.includes("焦点四"), "capped at 3 bullets");
      assert.ok(!pack.currentGoal.includes("不应胜出"), "cognition focus wins over latest user message");
    } finally {
      tmp.cleanup();
    }
  });

  it("bookmarks since last rollover only, capped at 5, chronological with anchors", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.append({ actor: "bot", kind: "bookmark", content: "上一段的决定不应出现" });
      seed.append({ actor: "system", kind: "rollover", content: "part rollover" });
      const ids: number[] = [];
      for (let i = 1; i <= 7; i += 1) {
        ids.push(seed.append({ actor: "bot", kind: "bookmark", content: `决定条目 ${i}` }).id);
      }
      seed.close();

      const pack = await switchPack(tmp, sessionId);
      assert.equal(pack.keyDecisions.length, 5, "newest 5 bookmarks only");
      assert.deepEqual(
        pack.keyDecisions.map((d) => d.text),
        ["决定条目 3", "决定条目 4", "决定条目 5", "决定条目 6", "决定条目 7"],
        "chronological order",
      );
      assert.deepEqual(
        pack.keyDecisions.map((d) => d.eventId),
        ids.slice(2),
      );
      for (const decision of pack.keyDecisions) {
        assert.match(pack.text, new RegExp(`- ${decision.text} \\[#e${decision.eventId}\\]`));
      }
      assert.ok(!pack.text.includes("上一段的决定"), "earlier-part bookmarks excluded");
    } finally {
      tmp.cleanup();
    }
  });

  it("falls back to cognition Decisions bullets when there are no bookmarks", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const anchor = seed.append({ actor: "user", kind: "message", content: "锚点事件" });
      seed.rewriteCognition(
        `# Cognition\n\n## 关键决定\n- 决定甲 [#e${anchor.id}]\n- 决定乙 [#e${anchor.id}]\n- 决定丙\n- 决定丁\n- 决定戊\n- 决定己\n`,
      );
      seed.close();

      const pack = await switchPack(tmp, sessionId);
      assert.deepEqual(
        pack.keyDecisions.map((d) => d.text),
        [`决定甲 [#e${anchor.id}]`, `决定乙 [#e${anchor.id}]`, "决定丙", "决定丁", "决定戊"],
        "at most 5 cognition decision bullets",
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("caller-supplied goal/decisions still win over everything assembled", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const anchor = seed.append({ actor: "user", kind: "message", content: "种子事件" });
      seed.append({ actor: "bot", kind: "bookmark", content: "书签决定不应胜出" });
      seed.rewriteCognition(`# Cognition\n\n## Current focus\n- 认知焦点不应胜出 [#e${anchor.id}]\n`);
      seed.close();

      const pack = await switchPack(tmp, sessionId, {
        currentGoal: "调用方目标",
        keyDecisions: [{ text: "调用方决定", eventId: anchor.id }],
      });
      assert.equal(pack.currentGoal, "调用方目标");
      assert.deepEqual(pack.keyDecisions, [{ text: "调用方决定", eventId: anchor.id }]);
    } finally {
      tmp.cleanup();
    }
  });

  it("verbatim conventions stay byte-identical in the pack", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const botLayer = "# 本 Bot 约定\n\n- 不要 force push\n- 方案确认前不要派活\n";
      writeBotFile(tmp.dataDir, "planner", "conventions.md", botLayer);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.saveGlobalConventions("# 全局约定\n\n- 汇报先说结论。\n");
      seed.saveWorkspaceConventions("# 工作区约定\n\n- 不要动 show 输出。\n");
      seed.append({ actor: "user", kind: "message", content: "任意目标" });
      seed.close();

      const pack = await switchPack(tmp, sessionId);
      assert.deepEqual(pack.verbatimConventions, {
        global: "# 全局约定\n\n- 汇报先说结论。\n",
        workspace: "# 工作区约定\n\n- 不要动 show 输出。\n",
        bot: botLayer,
      });
      const section = pack.text.split("## 用户约束（原话）")[1] ?? "";
      assert.ok(section.includes(botLayer.replace(/\s+$/, "")), "bot layer verbatim in pack");
      // And the plain builder keeps the same byte-identical contract.
      const built = buildHandoffPack({ verbatimConventions: pack.verbatimConventions ?? undefined });
      assert.ok(built.text.includes(botLayer.replace(/\s+$/, "")));
    } finally {
      tmp.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// §2 compact proposal textarea
// ---------------------------------------------------------------------------

const EPISODE_ISO = "2026-12-25T01:02:03.000Z";

function twoBotSnapshot(mainModel: string | null = "main-model"): WorkbenchSnapshot {
  return {
    workspaces: [
      {
        workspace: {
          workspaceId: "ws-a",
          name: "Alpha",
          dir: "/home/me/proj-a",
          defaultDevModel: null,
          defaultReviewModel: null,
          agentsMdPath: null,
        },
        bots: [
          {
            bot: {
              botId: "pm",
              name: "PM",
              role: "steward",
              workspaceId: "ws-a",
              mainModel,
              reflectModel: null,
              sessionId: "sess-pm",
            },
            session: null,
            executions: [],
          },
        ],
        agentSessions: [],
      },
    ],
  };
}

function headerFixture(): BotHeaderView {
  return {
    botId: "pm",
    workspaceId: "ws-a",
    sessionId: "sess-pm",
    part: 1,
    epoch: 1,
    contextTokens: 100,
    usableTokens: 1000,
    percent: 10,
    pendingRollover: false,
    effectiveModel: "main-model",
  };
}

function cognitionFixture(overrides: Partial<CognitionPanelView> = {}): CognitionPanelView {
  return {
    botId: "pm",
    current: "# Cognition\n- fact",
    history: [],
    pendingChecks: [
      {
        id: "pc_prop",
        scope: "bot",
        type: "proposal",
        suggestedLayer: "bot",
        suggestedText: "不要直推 master",
        conventionEventId: null,
        conventionExcerpt: "不要直推 master",
        suspicion: "硬规矩书签",
        evidenceEventIds: [7],
        status: "open",
        createdAt: EPISODE_ISO,
      },
    ],
    episodes: [],
    reflectionStatus: {
      botId: "pm",
      status: "succeeded",
      reason: "Reflection succeeded",
      lastRunAt: EPISODE_ISO,
      lastEventId: 3,
      lastEpisodeId: 5,
      pendingEvents: 0,
      pendingBookmarks: 0,
      pendingEpisodes: 0,
      reflectModel: "main-model",
    },
    ...overrides,
  };
}

function baseProps(overrides: Partial<WorkbenchAppProps> = {}): WorkbenchAppProps {
  return {
    snapshot: twoBotSnapshot(),
    selection: { kind: "bot", botId: "pm" },
    search: "",
    wsFilter: null,
    showBotSessions: true,
    expandedBots: [],
    mode: "chat",
    inspTab: "session",
    memTab: "cog",
    inspectorOpen: true,
    theme: "light",
    header: headerFixture(),
    conventions: { botId: "pm", content: "" },
    conventionsDraft: null,
    cognition: cognitionFixture(),
    selectedHistoryName: "",
    pendingChecksDone: [],
    handoffBotId: "",
    nativeView: null,
    homeHref: "/",
    error: null,
    notice: null,
    rolloverNotice: null,
    paletteOpen: false,
    paletteQuery: "",
    paletteHighlight: 0,
    paletteItems: [],
    modal: null,
    modalValues: initialWorkbenchAppModalValues,
    locale: "zh",
    ...overrides,
  };
}

const baseEnv: WorkbenchAppEnv = { h: descriptorElementFactory, locale: "zh", icons: {} };

describe("PR #18 §2: compact proposal textarea", () => {
  it("static CSS caps .wb-md-edit.wb-check-text at 48px..120px without touching .wb-md-edit", () => {
    const css = pluginFile("workbench-app.css");
    const rule = css.match(/\.wb-app \.wb-md-edit\.wb-check-text\{([^}]*)\}/);
    assert.ok(rule, ".wb-md-edit.wb-check-text rule present");
    assert.match(rule[1]!, /min-height:\s*48px/);
    assert.match(rule[1]!, /max-height:\s*120px/);
    assert.match(css, /\.wb-app \.wb-check \.wb-check-layers\{[^}]*margin:\s*4px 0 2px/);
    assert.match(css, /\.wb-app \.wb-check \.wb-check-actions\{[^}]*margin-top:\s*4px/);
    // Full editors keep their 330px height.
    assert.match(css, /\.wb-app \.wb-md-edit\{[^}]*min-height:\s*330px/);
    assert.ok(!css.includes("<style"), "static stylesheet only");
  });

  it("rendered standalone proposal textarea has rows=2 and class wb-check-text", () => {
    const tree = WorkbenchApp(baseProps(), baseEnv);
    const textarea = findByData(tree, "data-pending-text", "pc_prop");
    assert.ok(textarea, "proposal textarea rendered");
    assert.equal(textarea.type, "textarea");
    assert.equal(textarea.props["rows"], 2);
    assert.match(String(textarea.props["className"]), /wb-check-text/);
  });

  it("legacy side-panel proposal textarea is capped (rows=2, 48..120px style)", () => {
    const tree = CognitionPanel(
      { panel: cognitionFixture() },
      { h: descriptorElementFactory, locale: "zh" },
    );
    const textarea = findByData(tree, "data-pending-text", "pc_prop");
    assert.ok(textarea, "legacy proposal textarea rendered");
    assert.equal(textarea.props["rows"], 2);
    const style = textarea.props["style"] as Record<string, unknown>;
    assert.equal(style["minHeight"], 48);
    assert.equal(style["maxHeight"], 120);
  });
});

// ---------------------------------------------------------------------------
// §3 immediate 运行中
// ---------------------------------------------------------------------------

describe("PR #18 §3: server manual pass running-first", () => {
  it("records running before segmentChat (verified inside the stub segment caller)", async () => {
    let statusInsideSegment: string | undefined;
    let tmpRef: TempWorkbench | undefined;
    const tmp = createTempWorkbench({
      segmentModelCaller: async () => {
        statusInsideSegment = (await tmpRef?.server.reflectionStatus("planner"))?.status;
        return { title: "镜像讨论", summary: "讨论了镜像验收口径" };
      },
      // Direct caller avoids the fake-host one-shot poll (120s timeout).
      reflectionModelCaller: async (input) => ({
        cognition: `# Cognition\n- 讨论了镜像 [#e${input.events[0]?.id ?? 1}]\n`,
        pendingChecks: [],
        episodes: [],
      }),
    });
    tmpRef = tmp;
    try {
      const { sessionId } = await setupBot(tmp, "planner", { mainModel: "main/model" });
      assert.ok(sessionId);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      seed.append({ actor: "user", kind: "message", content: "我们来讨论端口镜像的验收口径" });
      seed.close();

      const final = await tmp.server.requestReflection("planner");
      assert.equal(statusInsideSegment, "running", "segment caller observed the running status");
      assert.notEqual(final.status, "running", "pass ends in a terminal status");
    } finally {
      tmp.cleanup();
    }
  });

  it("manual pass with no new material ends non-running (idle / No new events)", async () => {
    const tmp = createTempWorkbench();
    try {
      await setupBot(tmp, "planner", { mainModel: "main/model" });
      const status = await tmp.server.requestReflection("planner");
      assert.notEqual(status.status, "running");
      assert.equal(status.status, "idle");
      assert.equal(status.reason, "No new events");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #18 §3: presentational pending display", () => {
  it("pending bot shows 运行中 + disabled aria-busy button regardless of stale succeeded", () => {
    const tree = WorkbenchApp(
      baseProps({ inspTab: "memory", memTab: "cog", reflectionPendingBotId: "pm" }),
      baseEnv,
    );
    assert.equal(textOf(findByData(tree, "data-reflection-state")), "运行中");
    const button = findByData(tree, "data-act-reflect-now");
    assert.ok(button);
    assert.equal(button.props["disabled"], true);
    assert.equal(button.props["aria-busy"], true);
  });

  it("pending for another bot does not override this bot's status", () => {
    const tree = WorkbenchApp(
      baseProps({ inspTab: "memory", memTab: "cog", reflectionPendingBotId: "qa" }),
      baseEnv,
    );
    assert.equal(textOf(findByData(tree, "data-reflection-state")), "整理成功");
    const button = findByData(tree, "data-act-reflect-now");
    assert.ok(button);
    assert.notEqual(button.props["disabled"], true);
  });

  it("en pending shows Running", () => {
    const tree = WorkbenchApp(
      baseProps({ inspTab: "memory", memTab: "cog", reflectionPendingBotId: "pm", locale: "en" }),
      { ...baseEnv, locale: "en" },
    );
    assert.equal(textOf(findByData(tree, "data-reflection-state")), "Running");
  });

  it("side-panel CognitionPanel pending shows 运行中 and disables the button", () => {
    const tree = CognitionPanel(
      { panel: cognitionFixture(), reflectionPending: true },
      { h: descriptorElementFactory, locale: "zh" },
    );
    assert.equal(textOf(findByData(tree, "data-reflection-state")), "运行中");
    const button = findByData(tree, "data-reflect-now");
    assert.ok(button);
    assert.equal(button.props["disabled"], true);
    assert.equal(button.props["aria-busy"], true);
  });
});

// --- §3/§5.3 wrapper harness: synchronous pending + live tick guard --------

interface IntervalRecord {
  cb: () => void;
  ms: number;
  handle: { id: number; unref: () => void };
  cleared: boolean;
}

class FakeTimers {
  records: IntervalRecord[] = [];
  private nextId = 1;
  set = (cb: () => void, ms: number): { id: number; unref: () => void } => {
    const handle = { id: this.nextId++, unref: () => undefined };
    this.records.push({ cb, ms, handle, cleared: false });
    return handle;
  };
  clear = (handle: unknown): void => {
    const found = this.records.find((r) => r.handle === handle);
    if (found !== undefined) found.cleared = true;
  };
  latestLive(): IntervalRecord {
    const live = [...this.records].reverse().find((r) => !r.cleared);
    assert.ok(live, "expected a live interval");
    return live;
  }
}

async function withFakeTimers<T>(run: (timers: FakeTimers) => Promise<T>): Promise<T> {
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  const timers = new FakeTimers();
  globalThis.setInterval = timers.set as unknown as typeof setInterval;
  globalThis.clearInterval = timers.clear as unknown as typeof clearInterval;
  try {
    return await run(timers);
  } finally {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClear;
  }
}

class FakeHooks {
  private values: unknown[] = [];
  private idx = 0;
  private effects: Array<() => void | (() => void)> = [];
  private cleanups: Array<void | (() => void)> = [];
  beginRender(): void {
    this.idx = 0;
    this.effects = [];
  }
  useState = <T,>(initial: T): [T, (next: T) => void] => {
    const i = this.idx++;
    if (!(i in this.values)) this.values[i] = initial;
    const set = (next: T): void => {
      this.values[i] = next;
    };
    return [this.values[i] as T, set];
  };
  useEffect = (run: () => void | (() => void)): void => {
    this.effects.push(run);
  };
  runEffects(): void {
    for (const cleanup of this.cleanups) cleanup?.();
    this.cleanups = this.effects.map((run) => run());
  }
  unmount(): void {
    for (const cleanup of this.cleanups) cleanup?.();
    this.cleanups = [];
  }
}

describe("PR #18 §3+§5.3: standalone wrapper synchronous pending + snapshot tick", () => {
  it("click sets pending synchronously; stale live ticks keep 运行中 and call workbenchSnapshot", async () => {
    await withFakeTimers(async (timers) => {
      const hooks = new FakeHooks();
      let callsSnapshot = 0;
      const releaseRef: { fn: (() => void) | null } = { fn: null };
      const plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
        workbenchSnapshot: async () => {
          callsSnapshot += 1;
          return twoBotSnapshot();
        },
        readLayeredConventions: async (args) => ({
          botId: String(args["botId"]),
          workspaceId: "ws-a",
          global: "",
          workspace: "",
          bot: "",
        }),
        cognitionPanel: async (args) => cognitionFixture({ botId: String(args["botId"]) }),
        botHeader: async () => headerFixture(),
        requestReflection: async () =>
          await new Promise<unknown>((resolve) => {
            releaseRef.fn = () => resolve({ status: "succeeded" });
          }),
      };
      const deps: WebWrapperDeps = {
        useHeld: () => ({ kind: "ready", held: { plain } }),
        useState: hooks.useState,
        useEffect: hooks.useEffect,
        useCommand: () => undefined,
        useContext: () => false,
        createElement: descriptorElementFactory,
        locale: "zh",
        useRegistry: () => [],
      };
      const render = (): unknown => {
        hooks.beginRender();
        return WorkbenchAppWrapper({}, deps);
      };
      const settle = async (): Promise<void> => {
        hooks.runEffects();
        await flush();
      };

      render();
      await settle();
      let tree = render();
      click(findByData(tree, "data-insp-tab", "memory"));
      tree = render();
      await settle();
      tree = render();
      assert.equal(textOf(findByData(tree, "data-reflection-state")), "整理成功", "starts succeeded");

      const live = timers.latestLive();
      const button = findByData(tree, "data-act-reflect-now");
      assert.ok(button);
      click(button);
      // Synchronous: before the deferred request settles, the very next
      // render already shows 运行中 with a disabled button.
      tree = render();
      assert.equal(textOf(findByData(tree, "data-reflection-state")), "运行中", "pending synchronously");
      const pendingButton = findByData(tree, "data-act-reflect-now");
      assert.equal(pendingButton?.props["disabled"], true);
      assert.equal(pendingButton?.props["aria-busy"], true);

      // A live tick returning stale succeeded must not overwrite 运行中,
      // and must also refresh the snapshot (任务 tab) without resetting
      // the selection (still the pm Bot on the memory tab).
      const snapshotBase = callsSnapshot;
      live.cb();
      await flush();
      assert.equal(callsSnapshot, snapshotBase + 1, "tick calls workbenchSnapshot (§5.3)");
      tree = render();
      assert.equal(
        textOf(findByData(tree, "data-reflection-state")),
        "运行中",
        "stale succeeded tick does not overwrite pending display",
      );
      assert.ok(findByData(tree, "data-reflection-status"), "still on the cognition/reflection view");

      // Settle: pending clears, then refresh shows the polled succeeded.
      releaseRef.fn?.();
      await flush();
      tree = render();
      await settle();
      tree = render();
      assert.equal(textOf(findByData(tree, "data-reflection-state")), "整理成功");
      assert.notEqual(findByData(tree, "data-act-reflect-now")?.props["disabled"], true);
      hooks.unmount();
    });
  });
});

// ---------------------------------------------------------------------------
// §4 language consistency
// ---------------------------------------------------------------------------

function eventFixture(partial: Partial<EventRecord>): EventRecord {
  return {
    id: 1,
    ts: EPISODE_ISO,
    scope: "bot",
    workspace_id: "ws-a",
    bot_id: "pm",
    session_id: "sess-pm",
    actor: "user",
    kind: "message",
    content: "",
    meta_json: "{}",
    ...partial,
  };
}

describe("PR #18 §4: detectConversationLanguage", () => {
  it("detects zh, en, and undecidable fallback", () => {
    assert.equal(detectConversationLanguage(["先看方案对比，再决定端口镜像怎么做"]), "zh");
    assert.equal(detectConversationLanguage(["Please compare the two mirror plans first"]), "en");
    assert.equal(detectConversationLanguage([]), "zh", "no texts falls back to zh");
    assert.equal(detectConversationLanguage(["12345 !!!"]), "zh", "no letters falls back to zh");
    assert.equal(
      detectConversationLanguage(["hello world this is a long english sentence 你好"]),
      "en",
      "mostly-English with a trace of CJK stays en",
    );
    assert.equal(
      detectConversationLanguage(["我需要你帮我完成这个任务 please help me"]),
      "zh",
      "CJK-dominant mixed text is zh",
    );
  });

  it("reflection prompt carries the matching language rule and verbatim exception", () => {
    const zhPrompt = buildReflectionPrompt({
      botId: "pm",
      workspaceId: "ws-a",
      conventions: "- 不要直推 master",
      currentCognition: "# Cognition",
      events: [eventFixture({ id: 2, content: "请先看方案对比再决定验收口径" })],
      bookmarks: [],
      episodes: [],
      lastEventId: 0,
      lastEpisodeId: 0,
      cognitionTokenBudget: 1000,
    });
    assert.match(zhPrompt, /7\. 语言一致：用中文撰写 cognition/);
    assert.ok(zhPrompt.includes("suggestedText"), "verbatim exception names suggestedText");
    assert.ok(zhPrompt.includes("绝不翻译"), "never translate the verbatim fields");

    const enPrompt = buildReflectionPrompt({
      botId: "pm",
      workspaceId: "ws-a",
      conventions: "- never force push",
      currentCognition: "# Cognition",
      events: [eventFixture({ id: 2, content: "Please compare the two plans before deciding" })],
      bookmarks: [],
      episodes: [],
      lastEventId: 0,
      lastEpisodeId: 0,
      cognitionTokenBudget: 1000,
    });
    assert.match(enPrompt, /7\. Language consistency: write cognition/);
    assert.ok(!enPrompt.includes("用中文撰写 cognition"), "en prompt has no zh rule");
  });

  it("chat-segment prompt carries the matching language rule", () => {
    const zhPrompt = buildChatSegmentPrompt({
      botId: "pm",
      workspaceId: "ws-a",
      sessionId: "sess-pm",
      events: [eventFixture({ id: 3, content: "我们讨论了端口镜像的验收口径" })],
    });
    assert.match(zhPrompt, /用中文撰写 title 和 summary/);
    const enPrompt = buildChatSegmentPrompt({
      botId: "pm",
      workspaceId: "ws-a",
      sessionId: "sess-pm",
      events: [eventFixture({ id: 3, content: "We discussed the mirror acceptance criteria" })],
    });
    assert.match(enPrompt, /write the title and summary in English/);
    assert.ok(!enPrompt.includes("用中文撰写"), "en segment prompt has no zh rule");
  });

  it("localized deterministic fallback title/summary (zh and en)", () => {
    const zhEvents = [
      eventFixture({ id: 11, actor: "user", kind: "message", content: "请把简介更新为新简介" }),
      eventFixture({ id: 12, actor: "bot", kind: "message", content: "好的，我来更新简介" }),
      eventFixture({
        id: 13,
        actor: "bot",
        kind: "tool_call",
        content: "tool run",
        meta_json: JSON.stringify({ toolName: "memory_search" }),
      }),
      eventFixture({ id: 14, actor: "bot", kind: "bookmark", content: "汇报先说结论" }),
    ];
    const zhSummary = deterministicSegmentSummary(zhEvents);
    assert.match(zhSummary, /对话片段（events 11-14/);
    assert.match(zhSummary, /用户首条：请把简介更新为新简介/);
    assert.match(zhSummary, /Bot 末条：好的，我来更新简介/);
    assert.match(zhSummary, /工具：memory_search/);
    assert.match(zhSummary, /书签：汇报先说结论/);

    const enEvents = [
      eventFixture({ id: 21, actor: "user", kind: "message", content: "Please update the profile" }),
      eventFixture({ id: 22, actor: "bot", kind: "message", content: "Done, the profile is updated" }),
    ];
    const enSummary = deterministicSegmentSummary(enEvents);
    assert.match(enSummary, /Chat segment \(events 21-22/);
    assert.match(enSummary, /User first: Please update the profile/);
    assert.match(enSummary, /Bot last: Done, the profile is updated/);
    assert.equal(deterministicSegmentTitle([], "zh"), "对话片段");
    assert.equal(deterministicSegmentSummary([], "zh"), "空对话片段。");
    assert.equal(deterministicSegmentTitle([], "en"), "Chat segment");
    assert.equal(deterministicSegmentSummary([], "en"), "Empty chat segment.");
    assert.ok(deterministicSegmentTitle(zhEvents).length > 0);
  });

  it("default proposal suspicion localizes by conversation language", async () => {
    const zhTmp = createTempWorkbench();
    try {
      await setupBot(zhTmp, "planner", { mainModel: "main/model" });
      const seed = openSeedMemory(zhTmp.dataDir, "planner", "ws-a");
      const message = seed.append({ actor: "user", kind: "message", content: "先看方案对比再决定" });
      const bookmark = seed.append({ actor: "bot", kind: "bookmark", content: "不要直推 master" });
      const result = await seed.reflect(async () => ({
        cognition: `# Cognition\n- 事实 [#e${message.id}]\n`,
        pendingChecks: [
          {
            type: "proposal",
            suggestedText: "不要直推 master",
            evidenceEventIds: [bookmark.id],
          },
        ],
      }));
      seed.close();
      assert.equal(result.pendingChecks[0]?.suspicion, "硬规矩书签，建议写入约定，等待用户确认。");
    } finally {
      zhTmp.cleanup();
    }

    const enTmp = createTempWorkbench();
    try {
      await setupBot(enTmp, "planner", { mainModel: "main/model" });
      const seed = openSeedMemory(enTmp.dataDir, "planner", "ws-a");
      const message = seed.append({ actor: "user", kind: "message", content: "Please compare the plans first" });
      const bookmark = seed.append({ actor: "bot", kind: "bookmark", content: "Never force push" });
      const result = await seed.reflect(async () => ({
        cognition: `# Cognition\n- fact [#e${message.id}]\n`,
        pendingChecks: [
          {
            type: "proposal",
            suggestedText: "Never force push",
            evidenceEventIds: [bookmark.id],
          },
        ],
      }));
      seed.close();
      assert.equal(
        result.pendingChecks[0]?.suspicion,
        "Hard-rule bookmark proposed as a convention; awaiting user confirmation.",
      );
    } finally {
      enTmp.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// §5 delegation hardening
// ---------------------------------------------------------------------------

const PARENT_CHOICE = {
  provider: "prov-uuid-1234",
  model: "acme/dev-1",
  thinking: "medium",
} as const;

describe("PR #18 §5: delegation model resolution", () => {
  it("inherits the parent session's selected choice when no defaults/mainModel exist", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp, "planner");
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice: { ...PARENT_CHOICE } });
      const view = await tmp.server.delegateToAgent(sessionId, { role: "dev", brief: "inherit me" });
      assert.equal(view.status, "running");
      assert.deepEqual(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, { ...PARENT_CHOICE });
      assert.equal(view.model, "prov-uuid-1234/acme/dev-1");
    } finally {
      tmp.cleanup();
    }
  });

  it("explicit model and workspace role defaults still win (research uses dev default)", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.server.store.updateWorkspace("ws-a", {
        defaultDevModel: "acme/ws-dev",
        defaultReviewModel: "acme/ws-review",
      });
      const { sessionId } = await setupBot(tmp, "planner", { mainModel: "acme/main" });
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice: { ...PARENT_CHOICE } });

      await tmp.server.delegateToAgent(sessionId, { role: "dev", brief: "dev work" });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "acme/ws-dev");

      await tmp.server.delegateToAgent(sessionId, { role: "review", brief: "review work" });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "acme/ws-review");

      await tmp.server.delegateToAgent(sessionId, { role: "research", brief: "research work" });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "acme/ws-dev");

      await tmp.server.delegateToAgent(sessionId, { role: "dev", brief: "explicit work", model: "acme/chosen" });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "acme/chosen");
    } finally {
      tmp.cleanup();
    }
  });

  it("QA ①: bare non-provider/model strings are skipped down to the parent session choice", async () => {
    const tmp = createTempWorkbench();
    try {
      // Workspace dev default and bot mainModel are both bare (no `/`):
      // neither is host-usable, so delegation must inherit the parent
      // session's selected choice object instead of either string.
      tmp.server.store.updateWorkspace("ws-a", { defaultDevModel: "bare-dev" });
      const { sessionId } = await setupBot(tmp, "planner", { mainModel: "bare-main" });
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice: { ...PARENT_CHOICE } });

      const view = await tmp.server.delegateToAgent(sessionId, { role: "dev", brief: "inherit past bare strings" });
      assert.equal(view.status, "running");
      assert.deepEqual(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, { ...PARENT_CHOICE });
      assert.equal(view.model, "prov-uuid-1234/acme/dev-1");

      // A bare explicit model is likewise skipped, falling through to
      // the (valid) workspace role default once one is configured.
      tmp.server.store.updateWorkspace("ws-a", { defaultDevModel: "acme/ws-dev" });
      await tmp.server.delegateToAgent(sessionId, {
        role: "dev",
        brief: "bare explicit skipped",
        model: "bare-explicit",
      });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "acme/ws-dev");
    } finally {
      tmp.cleanup();
    }
  });

  it("QA ②: review never falls through to defaultDevModel", async () => {
    const tmp = createTempWorkbench();
    try {
      // defaultReviewModel unset, defaultDevModel set: review must use
      // bot.mainModel — never the dev default.
      tmp.server.store.updateWorkspace("ws-a", {
        defaultDevModel: "acme/ws-dev",
        defaultReviewModel: null,
      });
      const { sessionId } = await setupBot(tmp, "planner", { mainModel: "acme/main" });
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice: { ...PARENT_CHOICE } });

      await tmp.server.delegateToAgent(sessionId, { role: "review", brief: "review me" });
      assert.equal(
        tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model,
        "acme/main",
        "review uses mainModel, not defaultDevModel",
      );

      // With mainModel also unusable (bare), review inherits the parent
      // session choice — still never defaultDevModel.
      tmp.server.store.updateBot("planner", { mainModel: "bare-main" });
      await tmp.server.delegateToAgent(sessionId, { role: "review", brief: "review inherited" });
      assert.deepEqual(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, { ...PARENT_CHOICE });
    } finally {
      tmp.cleanup();
    }
  });

  it("no resolvable model fails no_model terminally with no execution session", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp, "planner");
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice: null });
      const makesBefore = tmp.fakeHost.makeWorkspaceCalls.length;

      const view = await tmp.server.delegateToAgent(sessionId, { role: "dev", brief: "cannot run" });
      assert.match(view.error ?? "", /no_model/);
      assert.equal(view.status, "failed");
      assert.equal(view.execSession, null);
      assert.match(view.summary ?? "", /no_model/);
      assert.equal(
        tmp.fakeHost.makeWorkspaceCalls.length,
        makesBefore,
        "no execution session was created",
      );
      const checked = await tmp.server.checkDelegation(sessionId, { execId: view.execId });
      assert.equal(checked.delegation?.status, "failed", "row is terminal failed");
      assert.match(checked.delegation?.error ?? "", /no_model/);
    } finally {
      tmp.cleanup();
    }
  });

  it("crash recovery reuses the stored resolved choice, not a later selection", async () => {
    const tmp = createTempWorkbench();
    let restarted: WorkbenchServer | undefined;
    try {
      const { sessionId } = await setupBot(tmp, "planner");
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice: { ...PARENT_CHOICE } });
      tmp.fakeHost.makeWorkspaceError = new Error("host down");
      const stuck = await tmp.server.delegateToAgent(sessionId, { role: "dev", brief: "recover me" });
      assert.equal(stuck.status, "creating");
      assert.equal(stuck.model, "prov-uuid-1234/acme/dev-1");
      tmp.fakeHost.makeWorkspaceError = null;
      // The parent session's selection changes before recovery; the
      // stored choice must still win.
      tmp.fakeHost.modelInfoBySession.set(sessionId, {
        choice: { provider: "other", model: "other/model" },
      });
      tmp.server.close();
      restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      await restarted.startupRecovery;
      const recovered = (await restarted.checkDelegation(sessionId, { execId: stuck.execId })).delegation;
      assert.equal(recovered?.status, "running");
      assert.deepEqual(
        tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model,
        { ...PARENT_CHOICE },
        "recovery reuses the stored resolved choice",
      );
    } finally {
      restarted?.close();
      tmp.cleanup();
    }
  });

  it("delegation guidance is strictly neutral (PR #19 §3): all four tools, name/model/includeArchived, no workflow prescription", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp, "planner", { mainModel: "main-model" });
      const rendered = await tmp.server.renderContext(sessionId);
      const all = `${rendered.staticPrefix}\n${rendered.epochSnapshot}`;
      for (const tool of ["delegate_to_agent", "check_delegation", "cancel_delegation", "archive_delegation"]) {
        assert.match(all, new RegExp(tool), `${tool} named in the rendered guidance`);
        assert.match(MEMORY_CAPABILITY_NOTES, new RegExp(tool));
        assert.match(BOT_BUILTIN_TOOLS_NOTES, new RegExp(tool));
      }
      for (const needle of [/name/, /model/, /role/, /workspaceId/, /includeArchived/, /memory_read/, /resultEvent/]) {
        assert.match(MEMORY_CAPABILITY_NOTES, needle);
        assert.match(all, needle);
      }
      for (const needle of [/name/, /model/, /workspaceId/, /includeArchived/]) {
        assert.match(BOT_BUILTIN_TOOLS_NOTES, needle);
      }
      assert.match(all, /decided by the user's request, this Bot's profile\/workflow, and the conventions/);
      for (const banned of [/design-then-delegate/i, /do not implement code yourself/i, /produce the design/i, /then delegate review/i]) {
        assert.doesNotMatch(all, banned, `guidance must stay neutral: ${banned}`);
        assert.doesNotMatch(MEMORY_CAPABILITY_NOTES, banned);
        assert.doesNotMatch(BOT_BUILTIN_TOOLS_NOTES, banned);
      }
    } finally {
      tmp.cleanup();
    }
  });
});
