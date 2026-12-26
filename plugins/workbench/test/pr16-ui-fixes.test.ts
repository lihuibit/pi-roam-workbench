// PR #16 regression tests:
// §2 cognition view/edit toggle (no duplicate <pre> + <textarea>),
// §3 proposal rationale contrast (wb-check-reason + muted wb-src/ep-meta),
// §4 provider-UUID model display stripping with raw title,
// §5 localized reflection reasons / episode kinds / local timestamps.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { messages } from "../messages.ts";
import { episodeKindLabel as episodeKindLabelFromMessages, formatReflectionReason as formatReflectionReasonFromMessages } from "../messages.ts";
import type { BotHeaderView, CognitionPanelView, WorkbenchSnapshot } from "../contract.ts";
import {
  WorkbenchApp,
  episodeKindLabel,
  formatLocalTimestamp,
  formatModelDisplay,
  formatReflectionReason,
  initialWorkbenchAppModalValues,
  type WorkbenchAppEnv,
  type WorkbenchAppProps,
} from "../app-ui.ts";
import { formatModelDisplay as formatModelDisplayFromUi } from "../ui.ts";
import { descriptorElementFactory } from "../web-host.ts";
import { WorkbenchAppWrapper, type WebWrapperDeps } from "../web-wrappers.ts";

// ---------------------------------------------------------------------------
// Descriptor walking (mirrors workbench-app.test.ts / pr15 tests)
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

function findAllByData(node: unknown, attr: string, out: Descriptor[] = []): Descriptor[] {
  if (Array.isArray(node)) {
    for (const child of node) findAllByData(child, attr, out);
    return out;
  }
  if (!isDescriptor(node)) return out;
  if (attr in node.props) out.push(node);
  for (const child of node.children) findAllByData(child, attr, out);
  return out;
}

function findAllByTitle(node: unknown, title: string, out: Descriptor[] = []): Descriptor[] {
  if (Array.isArray(node)) {
    for (const child of node) findAllByTitle(child, title, out);
    return out;
  }
  if (!isDescriptor(node)) return out;
  if (node.props["title"] === title) out.push(node);
  for (const child of node.children) findAllByTitle(child, title, out);
  return out;
}

function findByClass(node: unknown, cls: string): Descriptor | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByClass(child, cls);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isDescriptor(node)) return null;
  if (node.props["className"] === cls) return node;
  for (const child of node.children) {
    const found = findByClass(child, cls);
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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const UUID_MODEL = "e699d1ae-1111-2222-3333-444444444444/workbuddy/hy4.1-flash";
const LAST_RUN_ISO = "2026-12-25T10:31:20.723Z";
const EPISODE_ISO = "2026-12-25T01:02:03.000Z";

const HEADER: BotHeaderView = {
  botId: "pm",
  workspaceId: "ws-a",
  sessionId: "sess-pm",
  part: 2,
  epoch: 3,
  contextTokens: 100,
  usableTokens: 1000,
  percent: 10,
  pendingRollover: false,
  effectiveModel: UUID_MODEL,
};

function cognitionWith(overrides: Partial<CognitionPanelView> = {}): CognitionPanelView {
  return {
    botId: "pm",
    current: "# Core\n- ship it",
    history: [],
    pendingChecks: [
      {
        id: "pc1",
        scope: "bot",
        type: "proposal",
        status: "open",
        suggestedLayer: "bot",
        suggestedText: "do not force push",
        conventionExcerpt: "do not force push",
        suspicion: "Repeated force-push warnings in recent turns",
        conventionEventId: 84,
        evidenceEventIds: [84],
        createdAt: EPISODE_ISO,
      },
    ],
    episodes: [
      {
        id: 5,
        kind: "chat_segment",
        title: "Mirror discussion",
        summary: "compared options",
        ts: EPISODE_ISO,
        startEventId: 1,
        endEventId: 3,
      },
      {
        id: 6,
        kind: "agent_run",
        title: "Run",
        summary: "did work",
        ts: EPISODE_ISO,
        startEventId: 4,
        endEventId: 4,
      },
    ],
    reflectionStatus: {
      botId: "pm",
      status: "running",
      reason: "Reflection in progress",
      lastRunAt: LAST_RUN_ISO,
      lastEventId: 10,
      lastEpisodeId: 2,
      pendingEvents: 1,
      pendingBookmarks: 0,
      pendingEpisodes: 0,
      reflectModel: UUID_MODEL,
    },
    ...overrides,
  };
}

function snapshotWith(mainModel: string | null): WorkbenchSnapshot {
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

function baseProps(overrides: Partial<WorkbenchAppProps> = {}): WorkbenchAppProps {
  return {
    snapshot: snapshotWith("main-model"),
    selection: { kind: "bot", botId: "pm" },
    search: "",
    wsFilter: null,
    showBotSessions: true,
    expandedBots: [],
    mode: "chat",
    inspTab: "memory",
    memTab: "cog",
    inspectorOpen: true,
    theme: "light",
    header: HEADER,
    conventions: { botId: "pm", content: "" },
    conventionsDraft: null,
    cognition: cognitionWith(),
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

function baseEnv(overrides: Partial<WorkbenchAppEnv> = {}): WorkbenchAppEnv {
  return { h: descriptorElementFactory, locale: "zh", icons: {}, ...overrides };
}

function expectedLocal(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// §1 is covered in packages/memory-core/test/pr16-handoff-pointer.test.ts
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// §2 Cognition view/edit toggle (pure app-ui)
// ---------------------------------------------------------------------------

describe("PR #16 §2: cognition view/edit toggle", () => {
  it("view mode (default) shows only the <pre> plus a compact Edit button in the header row", () => {
    for (const [locale, editLabel] of [["zh", "编辑"], ["en", "Edit"]] as const) {
      const tree = WorkbenchApp(baseProps({ locale }), baseEnv({ locale }));
      const pre = findByData(tree, "data-cognition-current");
      assert.ok(pre, `${locale}: view <pre> rendered`);
      assert.equal(pre.props["className"], "wb-md-view");
      assert.equal(textOf(pre), "# Core\n- ship it");
      assert.equal(findByData(tree, "data-cognition-editor"), null, `${locale}: no textarea in view mode`);
      assert.equal(findByData(tree, "data-act-save-cognition"), null, `${locale}: no save in view mode`);
      assert.equal(findByData(tree, "data-act-cancel-cognition"), null, `${locale}: no cancel in view mode`);
      const editBtn = findByData(tree, "data-act-edit-cognition");
      assert.ok(editBtn, `${locale}: edit button rendered`);
      assert.equal(textOf(editBtn), editLabel);
      // The edit button sits in the .wb-file-h header row.
      const headerRow = findByClass(tree, "wb-file-h");
      assert.ok(headerRow, "file header row present");
      assert.ok(findByData(headerRow, "data-act-edit-cognition"), "edit button inside wb-file-h");
    }
  });

  it("clicking Edit fires onStartEditCognition; edit mode swaps <pre> for textarea + cancel/save foot", () => {
    let starts = 0;
    const viewTree = WorkbenchApp(
      baseProps(),
      baseEnv({
        onStartEditCognition: () => {
          starts += 1;
        },
      }),
    );
    click(findByData(viewTree, "data-act-edit-cognition"));
    assert.equal(starts, 1);

    const saved: unknown[] = [];
    let cancels = 0;
    const editTree = WorkbenchApp(
      baseProps({ editingCognition: true, cognitionDraft: "# Core\n- edited" }),
      baseEnv({
        onSaveCognition: (botId, content) => saved.push([botId, content]),
        onCancelEditCognition: () => {
          cancels += 1;
        },
      }),
    );
    assert.equal(findByData(editTree, "data-cognition-current"), null, "no <pre> in edit mode");
    assert.equal(findByData(editTree, "data-act-edit-cognition"), null, "no edit button in edit mode");
    const editor = findByData(editTree, "data-cognition-editor");
    assert.ok(editor, "textarea rendered in edit mode");
    assert.equal(editor.props["className"], "wb-md-edit");
    assert.equal(editor.props["value"], "# Core\n- edited");
    const cancelBtn = findByData(editTree, "data-act-cancel-cognition");
    assert.ok(cancelBtn, "cancel button rendered");
    assert.equal(textOf(cancelBtn), "取消");
    const saveBtn = findByData(editTree, "data-act-save-cognition");
    assert.ok(saveBtn, "save button rendered");
    assert.match(textOf(saveBtn), /保存认知/);
    // Save/cancel live in the .wb-md-foot row.
    const foot = findByClass(editTree, "wb-md-foot");
    assert.ok(foot, "edit foot row present");
    assert.ok(findByData(foot, "data-act-cancel-cognition"));
    assert.ok(findByData(foot, "data-act-save-cognition"));

    click(cancelBtn);
    assert.equal(cancels, 1);
    click(saveBtn);
    assert.deepEqual(saved, [["pm", "# Core\n- edited"]]);
  });

  it("en edit mode labels are Cancel / Save cognition", () => {
    const tree = WorkbenchApp(
      baseProps({ locale: "en", editingCognition: true }),
      baseEnv({ locale: "en" }),
    );
    assert.equal(textOf(findByData(tree, "data-act-cancel-cognition")), "Cancel");
    assert.match(textOf(findByData(tree, "data-act-save-cognition")!), /Save cognition/);
  });
});

// Wrapper state (FakeHooks, mirroring workbench-app.test.ts)
class FakeHooks {
  private values: unknown[] = [];
  private idx = 0;
  effects: Array<() => void | (() => void)> = [];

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
    for (const run of this.effects) run();
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("PR #16 §2: wrapper editingCognition state machine", () => {
  it("Edit → editor, Cancel/Save → view, sub-tab switch resets", async () => {
    const hooks = new FakeHooks();
    const savedCalls: Array<Record<string, unknown>> = [];
    const twoBots: WorkbenchSnapshot = {
      workspaces: [
        {
          workspace: snapshotWith("main-model").workspaces[0]!.workspace,
          bots: [
            snapshotWith("main-model").workspaces[0]!.bots[0]!,
            {
              bot: { ...snapshotWith("main-model").workspaces[0]!.bots[0]!.bot, botId: "qa", name: "QA", sessionId: "sess-qa" },
              session: null,
              executions: [],
            },
          ],
          agentSessions: [],
        },
      ],
    };
    type Plain = Record<string, (args: Record<string, unknown>) => Promise<unknown>>;
    const plain: Plain = {
      workbenchSnapshot: async () => twoBots,
      readLayeredConventions: async (args) => ({
        botId: String(args["botId"]),
        workspaceId: "ws-a",
        global: "",
        workspace: "",
        bot: "",
      }),
      cognitionPanel: async () => cognitionWith(),
      botHeader: async () => HEADER,
      saveCognition: async (args) => {
        savedCalls.push(args);
        return {};
      },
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
    assert.ok(findByData(tree, "data-cognition-current"), "starts in view mode");
    assert.equal(findByData(tree, "data-cognition-editor"), null);

    click(findByData(tree, "data-act-edit-cognition"));
    tree = render();
    assert.ok(findByData(tree, "data-cognition-editor"), "Edit toggles to editor");
    assert.equal(findByData(tree, "data-cognition-current"), null);

    click(findByData(tree, "data-act-cancel-cognition"));
    tree = render();
    assert.ok(findByData(tree, "data-cognition-current"), "Cancel returns to view");
    assert.equal(findByData(tree, "data-cognition-editor"), null);

    click(findByData(tree, "data-act-edit-cognition"));
    tree = render();
    click(findByData(tree, "data-act-save-cognition"));
    await flush();
    tree = render();
    assert.deepEqual(savedCalls, [{ botId: "pm", content: "# Core\n- ship it" }]);
    assert.ok(findByData(tree, "data-cognition-current"), "Save returns to view");
    assert.equal(findByData(tree, "data-cognition-editor"), null);

    // Re-enter edit, then switch sub-tab away and back: view mode again.
    click(findByData(tree, "data-act-edit-cognition"));
    tree = render();
    assert.ok(findByData(tree, "data-cognition-editor"));
    click(findByData(tree, "data-mem-tab", "conv"));
    tree = render();
    click(findByData(tree, "data-mem-tab", "cog"));
    tree = render();
    assert.equal(findByData(tree, "data-cognition-editor"), null, "sub-tab switch resets editing");
    assert.ok(findByData(tree, "data-cognition-current"));

    // Re-enter edit, then switch Bot: view mode again.
    click(findByData(tree, "data-act-edit-cognition"));
    tree = render();
    assert.ok(findByData(tree, "data-cognition-editor"));
    const qaRow = findByData(tree, "data-bot-row", "qa");
    assert.ok(qaRow, "second Bot row rendered");
    click(qaRow);
    await settle();
    tree = render();
    assert.equal(findByData(tree, "data-cognition-editor"), null, "Bot switch resets editing");
    assert.ok(findByData(tree, "data-cognition-current"), "back in view mode after Bot switch");
  });
});

// ---------------------------------------------------------------------------
// §3 Contrast: wb-check-reason + muted wb-src / wb-ep-meta
// ---------------------------------------------------------------------------

describe("PR #16 §3: proposal rationale contrast", () => {
  it("suspicion renders with wb-check-reason (not wb-src mono); evidence keeps wb-src", () => {
    const tree = WorkbenchApp(baseProps({ inspTab: "session" }), baseEnv());
    const reason = findByClass(tree, "wb-check-reason");
    assert.ok(reason, "wb-check-reason rendered");
    assert.equal(textOf(reason), "Repeated force-push warnings in recent turns");
    assert.ok(
      !(reason.props["className"] as string).includes("wb-src"),
      "rationale no longer uses the faint mono source class",
    );
    const evidence = findByData(tree, "data-pending-evidence");
    assert.ok(evidence, "evidence anchors rendered");
    assert.equal(evidence.props["className"], "wb-src mono");
    assert.match(textOf(evidence), /\[#e84\]/);
  });

  it("stylesheet upgrades wb-src and wb-ep-meta to --wb-muted and defines wb-check-reason prose", () => {
    const pluginDir = join(dirname(fileURLToPath(import.meta.url)), "..");
    const css = readFileSync(join(pluginDir, "workbench-app.css"), "utf8");
    assert.match(
      css,
      /\.wb-check \.wb-src\{[^}]*color:\s*var\(--wb-muted\)/,
      "evidence anchors use --wb-muted",
    );
    assert.match(
      css,
      /\.wb-ep-meta\{[^}]*color:\s*var\(--wb-muted\)/,
      "episode metadata uses --wb-muted",
    );
    assert.match(
      css,
      /\.wb-check-reason\{font-size:\s*11\.5px;line-height:\s*1\.45;color:\s*var\(--wb-ink2\);margin-top:\s*3px\}/,
      "rationale prose class carries the specified declarations",
    );
    assert.ok(!/\.wb-check \.wb-src\{[^}]*--wb-faint/.test(css), "wb-src no longer faint");
    assert.ok(!/\.wb-ep-meta\{[^}]*--wb-faint/.test(css), "wb-ep-meta no longer faint");
  });
});

// ---------------------------------------------------------------------------
// §4 formatModelDisplay
// ---------------------------------------------------------------------------

describe("PR #16 §4: formatModelDisplay", () => {
  it("strips provider-UUID prefixes, preserves other names, nulls empty input", () => {
    for (const fn of [formatModelDisplay, formatModelDisplayFromUi]) {
      assert.equal(fn(null), null);
      assert.equal(fn(undefined), null);
      assert.equal(fn(""), null);
      assert.equal(fn(UUID_MODEL), "workbuddy/hy4.1-flash");
      assert.equal(
        fn("E699D1AE-1111-2222-3333-444444444444/workbuddy/hy4.1-flash"),
        "workbuddy/hy4.1-flash",
        "UUID matching is case-insensitive",
      );
      assert.equal(fn("anthropic/claude-sonnet-4-6"), "anthropic/claude-sonnet-4-6");
      assert.equal(fn("main-model"), "main-model");
      assert.equal(fn("fast/model"), "fast/model");
    }
    assert.equal(formatModelDisplay, formatModelDisplayFromUi, "one shared helper");
  });

  it("Memory reflection model and Session model show stripped text with raw title", () => {
    const memoryTree = WorkbenchApp(baseProps({ inspTab: "memory", memTab: "cog" }), baseEnv());
    const reflectSpans = findAllByTitle(memoryTree, UUID_MODEL);
    assert.ok(reflectSpans.length >= 1, "reflection model span carries raw title");
    assert.equal(textOf(reflectSpans[0]!), "workbuddy/hy4.1-flash");

    const sessionTree = WorkbenchApp(baseProps({ inspTab: "session" }), baseEnv());
    const row = findByData(sessionTree, "data-session-model");
    assert.ok(row, "session model row rendered");
    assert.equal(textOf(row), "workbuddy/hy4.1-flash");
    assert.equal(row.props["title"], UUID_MODEL);
  });

  it("Session model falls back to a stripped bot.mainModel, then (none) with no title", () => {
    const fallback = WorkbenchApp(
      baseProps({ inspTab: "session", header: null, snapshot: snapshotWith(UUID_MODEL), locale: "en" }),
      baseEnv({ locale: "en" }),
    );
    const row = findByData(fallback, "data-session-model");
    assert.ok(row);
    assert.equal(textOf(row), "workbuddy/hy4.1-flash");
    assert.equal(row.props["title"], UUID_MODEL);

    const neither = WorkbenchApp(
      baseProps({ inspTab: "session", header: null, snapshot: snapshotWith(null), locale: "en" }),
      baseEnv({ locale: "en" }),
    );
    const noneRow = findByData(neither, "data-session-model");
    assert.ok(noneRow);
    assert.equal(textOf(noneRow), "(none)");
    assert.equal(noneRow.props["title"], undefined);
  });

  it("reflection model (none) carries no title when no model is configured", () => {
    const cognition = cognitionWith();
    cognition.reflectionStatus = { ...cognition.reflectionStatus!, reflectModel: null };
    const tree = WorkbenchApp(baseProps({ cognition, locale: "en" }), baseEnv({ locale: "en" }));
    // The (none) reflect-model span is identifiable by its surrounding card; at
    // minimum no element may claim the UUID title in this render.
    assert.equal(findAllByTitle(tree, UUID_MODEL).length, 0);
  });
});

// ---------------------------------------------------------------------------
// §5 Reflection reasons, episode kinds, local timestamps
// ---------------------------------------------------------------------------

describe("PR #16 §5: formatReflectionReason", () => {
  it("running + Reflection in progress (any case) omits the suffix", () => {
    for (const m of [messages.zh, messages.en]) {
      assert.equal(formatReflectionReason("running", "Reflection in progress", m), null);
      assert.equal(formatReflectionReason("running", "REFLECTION IN PROGRESS", m), null);
      assert.equal(formatReflectionReasonFromMessages("running", "reflection in progress", m), null);
    }
    // A non-running status with the same prose passes through localized? No:
    // it is an unknown reason for that status, so it stays verbatim.
    assert.equal(formatReflectionReason("failed", "Reflection in progress", messages.en), "Reflection in progress");
  });

  it("localizes known built-in reasons in both locales, passes unknown verbatim", () => {
    assert.equal(formatReflectionReason("skipped", "no_model", messages.zh), "未配置可用模型");
    assert.equal(formatReflectionReason("skipped", "No model configured", messages.zh), "未配置可用模型");
    assert.equal(formatReflectionReason("skipped", "no_model", messages.en), "No model available");
    assert.equal(formatReflectionReason("skipped", "No model configured", messages.en), "No model available");
    assert.equal(formatReflectionReason("idle", "No new events", messages.zh), "暂无新事件");
    assert.equal(formatReflectionReason("idle", "Up to date", messages.zh), "暂无新事件");
    assert.equal(formatReflectionReason("idle", "No new events", messages.en), "Up to date");
    assert.equal(formatReflectionReason("idle", "Up to date", messages.en), "Up to date");
    assert.equal(formatReflectionReason("failed", "model exploded: xyz", messages.zh), "model exploded: xyz");
    assert.equal(formatReflectionReason("failed", "model exploded: xyz", messages.en), "model exploded: xyz");
    assert.equal(formatReflectionReason("idle", "", messages.en), null);
    assert.equal(formatReflectionReason("idle", null, messages.en), null);
    assert.equal(formatReflectionReason("idle", undefined, messages.en), null);
  });

  it("rendered state is clean: running shows just 运行中/Running; failed no_model is localized", () => {
    const zhTree = WorkbenchApp(baseProps(), baseEnv());
    assert.equal(textOf(findByData(zhTree, "data-reflection-state")), "运行中");
    const enTree = WorkbenchApp(baseProps({ locale: "en" }), baseEnv({ locale: "en" }));
    assert.equal(textOf(findByData(enTree, "data-reflection-state")), "Running");

    const failed = cognitionWith();
    failed.reflectionStatus = { ...failed.reflectionStatus!, status: "failed", reason: "no_model" };
    const failedTree = WorkbenchApp(baseProps({ cognition: failed }), baseEnv());
    const failedText = textOf(findByData(failedTree, "data-reflection-state"));
    assert.match(failedText, /未配置可用模型/);
    assert.ok(!failedText.includes("no_model"), "raw no_model code never leaks");
  });
});

describe("PR #16 §5: episodeKindLabel + formatLocalTimestamp", () => {
  it("localizes chat_segment/agent_run and falls back to the raw kind", () => {
    assert.equal(episodeKindLabel("chat_segment", messages.zh), "对话片段");
    assert.equal(episodeKindLabel("chat_segment", messages.en), "Chat segment");
    assert.equal(episodeKindLabel("agent_run", messages.zh), "执行记录");
    assert.equal(episodeKindLabel("agent_run", messages.en), "Agent run");
    assert.equal(episodeKindLabel("something_else", messages.zh), "something_else");
    assert.equal(episodeKindLabelFromMessages("chat_segment", messages.en), "Chat segment");
  });

  it("formatLocalTimestamp formats ISO locally, zero-padded, raw on invalid", () => {
    assert.equal(formatLocalTimestamp(LAST_RUN_ISO), expectedLocal(LAST_RUN_ISO));
    assert.match(formatLocalTimestamp(LAST_RUN_ISO), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.equal(formatLocalTimestamp("not-a-date"), "not-a-date");
    assert.equal(formatLocalTimestamp(""), "");
  });

  it("last-reflection and episode timeline show local time with raw ISO in title", () => {
    const tree = WorkbenchApp(baseProps(), baseEnv()); // zh, memory/cog
    const allText = textOf(tree);
    assert.ok(allText.includes(expectedLocal(LAST_RUN_ISO)), "上次整理 localized");
    assert.ok(allText.includes(expectedLocal(EPISODE_ISO)), "episode time localized");
    assert.ok(!allText.includes(LAST_RUN_ISO), "no raw UTC last-run ISO in body text");
    assert.ok(!allText.includes(EPISODE_ISO), "no raw UTC episode ISO in body text");
    assert.ok(allText.includes("对话片段"), "chat_segment localized in timeline");
    assert.ok(allText.includes("执行记录"), "agent_run localized in timeline");
    assert.ok(!allText.includes("chat_segment"), "raw kind never leaks in zh timeline");
    assert.ok(!allText.includes("agent_run"), "raw kind never leaks in zh timeline");

    const lastRunSpans = findAllByTitle(tree, LAST_RUN_ISO);
    assert.ok(lastRunSpans.length >= 1, "lastRunAt raw ISO in title");
    assert.equal(textOf(lastRunSpans[0]!), expectedLocal(LAST_RUN_ISO));

    const episodeMeta = findAllByTitle(tree, EPISODE_ISO);
    assert.ok(episodeMeta.length >= 2, "each episode meta carries raw ISO title");
    assert.match(textOf(episodeMeta[0]!), /对话片段/);
    assert.match(textOf(episodeMeta[1]!), /执行记录/);
    assert.equal(findAllByData(tree, "data-episode").length, 2);
  });

  it("en timeline uses Chat segment / Agent run", () => {
    const tree = WorkbenchApp(baseProps({ locale: "en" }), baseEnv({ locale: "en" }));
    const allText = textOf(tree);
    assert.ok(allText.includes("Chat segment"));
    assert.ok(allText.includes("Agent run"));
    assert.ok(!allText.includes("chat_segment"));
  });
});
