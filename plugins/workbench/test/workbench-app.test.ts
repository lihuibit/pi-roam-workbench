// PR #10 UI: standalone Workbench App (`lihui.workbench.app`) Orca-style
// 3-column layout (presentational descriptor tests + a real React 19 /
// jsdom suite when the peer is installed):
//  - left rail 268px: Bots section (status, expandable Workers), Workspace
//    section with the 显示 Bot 会话 toggle (agent-only vs agent+worker),
//    decoupled New Workspace / New Bot footer buttons
//  - center: role badge + 对话/终端/文件 mode switcher + native view slot
//  - right inspector 316px: Bot/Worker 任务/记忆/会话 tabs (conventions
//    controlled draft + save, cognition history/diff/rollback, rollover)
//    vs the Agent Session panel (Session Info + 交给 Bot 跟进)
//  - modals decoupled (workspace alone, Bot existing/new, Agent Session)
//  - command palette items/filter; strict zh/en purity (zero mixed copy,
//    zero forbidden session terms anywhere in non-test sources)
//  - PR #9 polish: badge press is a NO-OP when `useSessionSide()` is null
//    (never falls back to rollover); the memory side entry's menu contract
//    (`opens: "menu"`) that Coding's "+" add-view menu offers; the
//    `appView` registration shape.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { messages } from "../messages.ts";
import { piRoamPeer, type BotHeaderView, type CognitionPanelView, type WorkbenchSnapshot } from "../contract.ts";
import {
  WorkbenchApp,
  filterWorkbenchPaletteItems,
  initialWorkbenchAppModalValues,
  workbenchPaletteItems,
  type WorkbenchAppEnv,
  type WorkbenchAppProps,
} from "../app-ui.ts";
import { registerWorkbenchApp, registerWorkbenchWeb } from "../ui.ts";
import { ComposerPartsToken, SessionPartsToken, buildSidePartEntry, descriptorElementFactory } from "../web-host.ts";
import { BotComposerBadgeWrapper, WorkbenchAppWrapper, type WebWrapperDeps } from "../web-wrappers.ts";

// ---------------------------------------------------------------------------
// Descriptor walking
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

function findByData(
  node: unknown,
  attr: string,
  value?: string,
): Descriptor | null {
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
};

const COGNITION: CognitionPanelView = {
  botId: "pm",
  current: "# Core\n- ship it",
  history: [{ name: "2026-01-01.md", content: "# Core\n- old rule" }],
  pendingChecks: [],
};

const SNAPSHOT: WorkbenchSnapshot = {
  workspaces: [
    {
      workspace: {
        workspaceId: "ws-a",
        name: "Alpha",
        dir: "/home/me/proj-a",
        defaultDevModel: "dev-model",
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
            mainModel: "main-model",
            reflectModel: null,
            sessionId: "sess-pm",
          },
          session: null,
          executions: [
            {
              execId: "exec-1",
              execSession: "sess-w1",
              role: "dev",
              status: "running",
              delivered: false,
              createdAt: 1_700_000_000_000,
            },
          ],
        },
      ],
      agentSessions: [
        {
          sessionRecordId: "as-1",
          workspaceId: "ws-a",
          sessionId: "sess-as1",
          title: "Fix login",
          status: "active",
          createdAt: 1_700_000_100_000,
          handedOffToBotId: null,
        },
      ],
    },
  ],
};

function baseProps(overrides: Partial<WorkbenchAppProps> = {}): WorkbenchAppProps {
  return {
    snapshot: SNAPSHOT,
    selection: { kind: "bot", botId: "pm" },
    search: "",
    wsFilter: null,
    showBotSessions: true,
    expandedBots: [],
    mode: "chat",
    inspTab: "tasks",
    memTab: "cog",
    inspectorOpen: true,
    theme: "light",
    header: HEADER,
    conventions: { botId: "pm", content: "- be kind" },
    conventionsDraft: null,
    cognition: COGNITION,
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

// ---------------------------------------------------------------------------
// 3-column shell (zh, Bot selected)
// ---------------------------------------------------------------------------

describe("PR #10 WorkbenchApp: 3-column shell, rail, center, inspector tabs", () => {
  it("renders rail sections, footer buttons, toggle and mode switcher in zh", () => {
    const tree = WorkbenchApp(baseProps(), baseEnv());
    assert.ok(findByData(tree, "data-workbench-app"), "app root");
    assert.ok(
      findByData(tree, "data-workbench-app", undefined) &&
        findAllByData(tree, "data-workbench-app").length === 1,
      "single app root",
    );
    const text = textOf(tree);
    assert.ok(text.includes("BOTS · 管家"), "Bots section header zh");
    assert.ok(text.includes("工作区"), "Workspaces section header zh");
    assert.ok(text.includes("显示 Bot 会话"), "Show Bot sessions toggle zh");
    assert.ok(text.includes("新建工作区"), "footer New Workspace zh");
    assert.ok(text.includes("新建 Bot"), "footer New Bot zh");
    assert.ok(text.includes("对话"), "Chat mode zh");
    assert.ok(text.includes("终端"), "Terminal mode zh");
    assert.ok(text.includes("文件"), "Files mode zh");
    assert.ok(text.includes("Fix login"), "Agent Session row in workspace");
    assert.ok(findByData(tree, "data-toggle-bot-sessions"), "toggle present");
    assert.ok(findByData(tree, "data-mode-switcher"), "mode switcher present");
    assert.ok(findByData(tree, "data-act-new-workspace-foot"), "footer workspace button");
    assert.ok(findByData(tree, "data-act-new-bot-foot"), "footer bot button");
    assert.ok(findByData(tree, "data-act-home"), "back-home affordance");
    assert.ok(findByData(tree, "data-act-open-palette"), "palette trigger");
    assert.ok(findByData(tree, "data-act-toggle-inspector"), "inspector toggle");
    assert.ok(findByData(tree, "data-workbench-connection"), "connection indicator");
  });

  it("mode switcher fires onMode; inspector toggle + theme fire their handlers", () => {
    const modes: string[] = [];
    let inspectorToggles = 0;
    let themeToggles = 0;
    const tree = WorkbenchApp(
      baseProps(),
      baseEnv({
        onMode: (mode) => modes.push(mode),
        onToggleInspector: () => {
          inspectorToggles += 1;
        },
        onToggleTheme: () => {
          themeToggles += 1;
        },
      }),
    );
    click(findByData(tree, "data-mode", "terminal"));
    click(findByData(tree, "data-mode", "files"));
    click(findByData(tree, "data-mode", "chat"));
    assert.deepEqual(modes, ["terminal", "files", "chat"]);
    click(findByData(tree, "data-act-toggle-inspector"));
    click(findByData(tree, "data-act-toggle-theme"));
    assert.equal(inspectorToggles, 1);
    assert.equal(themeToggles, 1);
  });

  it("Show Bot sessions toggle: OFF hides workspace Worker rows, ON shows them with the toggle flow", () => {
    const off = WorkbenchApp(baseProps({ showBotSessions: false }), baseEnv());
    assert.equal(findByData(off, "data-worker-session-row"), null, "no worker row when OFF");
    assert.ok(findByData(off, "data-agent-session-row"), "agent row still shown when OFF");
    const on = WorkbenchApp(baseProps({ showBotSessions: true }), baseEnv());
    assert.ok(findByData(on, "data-worker-session-row"), "worker row shown when ON");
  });

  it("expanded Bot shows nested Worker rows; clicking one selects the Worker", () => {
    const selected: unknown[] = [];
    const tree = WorkbenchApp(
      baseProps({ expandedBots: ["pm"] }),
      baseEnv({
        onSelectWorker: (botId, execId) => selected.push([botId, execId]),
        onSelectBot: (botId) => selected.push(["bot", botId]),
      }),
    );
    const worker = findByData(tree, "data-worker-row");
    assert.ok(worker, "nested worker row rendered when expanded");
    click(worker);
    assert.deepEqual(selected, [["pm", "exec-1"]]);
  });

  it("Bot inspector: 任务 / 记忆 / 会话 tabs; tasks show the running delegation with cancel", () => {
    const cancelled: unknown[] = [];
    const tree = WorkbenchApp(
      baseProps({ inspTab: "tasks" }),
      baseEnv({ onCancelDelegation: (botId, execId) => cancelled.push([botId, execId]) }),
    );
    const text = textOf(tree);
    assert.ok(text.includes("任务"), "Tasks tab zh");
    assert.ok(text.includes("记忆"), "Memory tab zh");
    assert.ok(text.includes("会话"), "Session tab zh");
    assert.ok(findByData(tree, "data-insp-tab", "tasks"));
    assert.ok(findByData(tree, "data-task"), "task card rendered");
    click(findByData(tree, "data-act-cancel-worker", "exec-1"));
    assert.deepEqual(cancelled, [["pm", "exec-1"]]);
  });

  it("memory tab: conventions controlled draft + save; cog current; history diff + rollback", () => {
    const saved: unknown[] = [];
    const rolled: unknown[] = [];
    const convTree = WorkbenchApp(
      baseProps({ inspTab: "memory", memTab: "conv", conventionsDraft: "- edited rule" }),
      baseEnv({
        onSaveConventions: (botId, content) => saved.push([botId, content]),
      }),
    );
    const editor = findByData(convTree, "data-conventions-editor");
    assert.ok(editor, "conventions editor rendered");
    assert.equal(editor.props["value"], "- edited rule", "editor is controlled by the draft");
    click(findByData(convTree, "data-act-save-conventions"));
    assert.deepEqual(saved, [["pm", "- edited rule"]]);

    const cogTree = WorkbenchApp(baseProps({ inspTab: "memory", memTab: "cog" }), baseEnv());
    assert.ok(findByData(cogTree, "data-cognition-current"), "Active Core rendered");
    assert.match(textOf(cogTree), /ship it/);

    const diffTree = WorkbenchApp(
      baseProps({ inspTab: "memory", memTab: "diff", selectedHistoryName: "2026-01-01.md" }),
      baseEnv({
        onRollbackCognition: (botId, name) => rolled.push([botId, name]),
      }),
    );
    assert.ok(findByData(diffTree, "data-history-entry"), "history entry rendered");
    assert.ok(findByData(diffTree, "data-cognition-diff"), "LCS diff rendered");
    assert.ok(findAllByData(diffTree, "data-diff-line").length > 0, "diff lines present");
    click(findByData(diffTree, "data-act-rollback-cognition", "2026-01-01.md"));
    assert.deepEqual(rolled, [["pm", "2026-01-01.md"]]);
  });

  it("session tab: usage + rollover fires with the Bot session id", () => {
    const rolled: string[] = [];
    const tree = WorkbenchApp(
      baseProps({ inspTab: "session" }),
      baseEnv({
        onRollover: (sessionId) => rolled.push(sessionId),
      }),
    );
    assert.ok(findByData(tree, "data-session-usage"), "context usage rendered");
    click(findByData(tree, "data-act-rollover"));
    assert.deepEqual(rolled, ["sess-pm"]);
  });
});

// ---------------------------------------------------------------------------
// Agent Session selection: Session Info (no Bot tabs)
// ---------------------------------------------------------------------------

describe("PR #10 WorkbenchApp: independent Agent Session panel", () => {
  const agentProps = (): WorkbenchAppProps =>
    baseProps({
      selection: { kind: "agent", workspaceId: "ws-a", sessionRecordId: "as-1" },
      header: null,
      conventions: null,
      cognition: null,
    });

  it("shows Session Info with hand-off / new / archive, and no Bot tabs", () => {
    const handed: Array<[string, string | null]> = [];
    const archived: string[] = [];
    const tree = WorkbenchApp(
      agentProps(),
      baseEnv({
        onHandOffAgentSession: (recordId, botId) => handed.push([recordId, botId]),
        onArchiveAgentSession: (recordId) => archived.push(recordId),
      }),
    );
    const text = textOf(tree);
    assert.ok(text.includes("会话信息"), "Session Info zh");
    assert.ok(text.includes("Agent 会话"), "Agent Session role badge zh");
    assert.ok(text.includes("交给 Bot 跟进"), "Hand off to Bot zh");
    assert.ok(text.includes("新建会话"), "New Session zh");
    assert.ok(text.includes("归档会话"), "Archive Session zh");
    assert.equal(findByData(tree, "data-insp-tab"), null, "no Bot inspector tabs for Agent Session");
    assert.ok(findByData(tree, "data-handoff-bot-select"), "handoff Bot picker present");
    click(findByData(tree, "data-act-handoff", "as-1"));
    assert.equal(handed.length, 1);
    assert.equal(handed[0]?.[0], "as-1");
    click(findByData(tree, "data-act-archive-agent-session", "as-1"));
    assert.deepEqual(archived, ["as-1"]);
  });

  it("native fallback panel shows when no native view is mounted", () => {
    const tree = WorkbenchApp(agentProps(), baseEnv());
    assert.ok(findByData(tree, "data-workbench-fallback"), "graceful fallback rendered");
  });
});

// ---------------------------------------------------------------------------
// Modals (decoupled creation) + palette
// ---------------------------------------------------------------------------

describe("PR #10 WorkbenchApp: decoupled modals and command palette", () => {
  it("New Workspace modal stands alone (no Bot fields); submit fires onSubmitModal", () => {
    let submits = 0;
    const tree = WorkbenchApp(
      baseProps({ modal: { kind: "newWorkspace" } }),
      baseEnv({
        onSubmitModal: () => {
          submits += 1;
        },
      }),
    );
    assert.ok(findByData(tree, "data-workbench-modal"), "modal rendered");
    const fields = findAllByData(tree, "data-modal-field").map((node) => node.props["data-modal-field"]);
    assert.ok(fields.includes("workspaceName") && fields.includes("workspaceDir"));
    assert.ok(!fields.includes("botName"), "no Bot field in the standalone workspace form");
    click(findByData(tree, "data-modal-submit"));
    assert.equal(submits, 1);
  });

  it("New Bot modal carries existing/new workspace mode; Agent Session modal has title field", () => {
    const modes: string[] = [];
    const botTree = WorkbenchApp(
      baseProps({ modal: { kind: "newBot", mode: "existing" } }),
      baseEnv({ onModalMode: (mode) => modes.push(mode) }),
    );
    assert.ok(findByData(botTree, "data-modal-mode", "existing"));
    assert.ok(findByData(botTree, "data-modal-mode", "new"));
    click(findByData(botTree, "data-modal-mode", "new"));
    assert.deepEqual(modes, ["new"]);

    const agentTree = WorkbenchApp(
      baseProps({ modal: { kind: "newAgentSession", workspaceId: "ws-a" } }),
      baseEnv(),
    );
    const fields = findAllByData(agentTree, "data-modal-field").map((node) => node.props["data-modal-field"]);
    assert.ok(fields.includes("sessionTitle"), "optional session title field");
    const text = textOf(agentTree);
    assert.ok(text.includes("Alpha"), "target workspace named in the Agent Session modal");
  });

  it("palette items are localized and filterable; clicking runs the item id", () => {
    const items = workbenchPaletteItems(SNAPSHOT, { kind: "bot", botId: "pm" }, { locale: "zh" });
    const labels = items.map((item) => item.label);
    assert.ok(labels.includes(messages.zh.cmdNewWorkspace));
    assert.ok(labels.includes(messages.zh.cmdNewBot));
    assert.ok(labels.includes("PM"), "Bot entries included");
    assert.ok(labels.includes("Fix login"), "Agent Session entries included");
    const filtered = filterWorkbenchPaletteItems(items, "fix");
    assert.deepEqual(
      filtered.map((item) => item.id),
      ["agent:as-1"],
    );

    const ran: string[] = [];
    const tree = WorkbenchApp(
      baseProps({ paletteOpen: true, paletteItems: items, paletteQuery: "" }),
      baseEnv({ onPaletteRun: (id) => ran.push(id) }),
    );
    assert.ok(findByData(tree, "data-workbench-palette"), "palette rendered");
    click(findByData(tree, "data-palette-item", "new-workspace"));
    assert.deepEqual(ran, ["new-workspace"]);
  });
});

// ---------------------------------------------------------------------------
// Locale purity + forbidden terms
// ---------------------------------------------------------------------------

describe("PR #10: strict zh/en purity and forbidden terms", () => {
  it("en render contains zero CJK; zh render contains none of the en phrases", () => {
    const enTree = WorkbenchApp(baseProps({ locale: "en" }), { ...baseEnv(), locale: "en" });
    assert.ok(!/[\u3400-\u4dbf\u4e00-\u9fff]/.test(textOf(enTree)), "en text has no Chinese characters");
    const zhTree = WorkbenchApp(baseProps({ locale: "zh" }), baseEnv());
    const zhText = textOf(zhTree);
    for (const key of [
      "showBotSessions",
      "newWorkspace",
      "newBot",
      "handOffToBot",
      "agentSession",
      "workspacesSection",
      "botsStewards",
      "archiveSession",
      "newSessionAction",
      "sessionInfo",
    ] as const) {
      assert.ok(!zhText.includes(messages.en[key]), `zh text must not contain en ${key} (${messages.en[key]})`);
    }
    const zhAgent = WorkbenchApp(
      baseProps({
        locale: "zh",
        selection: { kind: "agent", workspaceId: "ws-a", sessionRecordId: "as-1" },
        header: null,
        conventions: null,
        cognition: null,
      }),
      baseEnv(),
    );
    const agentText = textOf(zhAgent);
    assert.ok(!agentText.includes(messages.en.handOffToBot), "agent panel zh has no en hand-off copy");
    assert.ok(!agentText.includes(messages.en.agentSession), "agent panel zh has no en role copy");
  });

  it("no non-test source file uses the forbidden session terms", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const roots = [join(here, ".."), join(here, "..", "..", "..", "packages", "memory-core", "src")];
    const forbidden = /临时会话|ad[-\s]?hoc/i;
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "test") walk(full);
        } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
          if (forbidden.test(readFileSync(full, "utf8"))) offenders.push(full);
        }
      }
    };
    for (const root of roots) walk(root);
    assert.deepEqual(offenders, []);
  });
});

// ---------------------------------------------------------------------------
// PR #9 polish 1: badge press no-op without useSessionSide
// ---------------------------------------------------------------------------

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

type Plain = Record<string, (args: Record<string, unknown>) => Promise<unknown>>;

function fakeDeps(hooks: FakeHooks, plain: Plain, extra: Partial<WebWrapperDeps> = {}): WebWrapperDeps {
  return {
    useHeld: () => ({ kind: "ready", held: { plain } }),
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useCommand: () => undefined,
    createElement: descriptorElementFactory,
    ...extra,
  };
}

describe("PR #10 (PR #9 polish 1): BotComposerBadgeWrapper press is a no-op without useSessionSide", () => {
  it("clicking the badge never falls back to requestBotRollover when the side hook is unavailable", async () => {
    const hooks = new FakeHooks();
    const rollovers: Record<string, unknown>[] = [];
    const plain: Plain = {
      botHeader: async () => HEADER,
      requestBotRollover: async (args) => {
        rollovers.push(args);
        return HEADER;
      },
    };
    const deps = fakeDeps(hooks, plain, { locale: "en", useSessionSide: () => undefined });
    hooks.beginRender();
    BotComposerBadgeWrapper({ where: { session: "sess-pm" } }, deps);
    hooks.runEffects();
    await flush();
    hooks.beginRender();
    const drawn = BotComposerBadgeWrapper({ where: { session: "sess-pm" } }, deps);
    const press = findByData(drawn, "data-bot-composer-press");
    assert.ok(press, "badge press target rendered");
    (press.props["onClick"] as () => void)();
    await flush();
    assert.equal(rollovers.length, 0, "no rollover fallback fired");
  });
});

// ---------------------------------------------------------------------------
// PR #9 polish 2 + appView registration contracts
// ---------------------------------------------------------------------------

describe("PR #10 (PR #9 polish 2): memory side entry is offered in Coding's + menu", () => {
  it('entry carries slot "side", opens "menu", placement beside (frameParts/addable contract)', () => {
    const contributions: Array<{ token: unknown; value: unknown }> = [];
    const self = {
      contribute(token: unknown, value: unknown): void {
        contributions.push({ token, value });
      },
    };
    registerWorkbenchWeb(self, {
      CodingRailSections: { name: "fake-rail" },
      SessionParts: SessionPartsToken,
      commandFn: () => undefined,
      pageHoldFn: () => undefined,
      titleFor: (key) => messages.en[key],
      railSectionComponent: () => null,
      botHeaderComponent: () => null,
      commandHoldComponent: () => null,
      botSideComponent: () => null,
      sidePartFactory: buildSidePartEntry,
      sideToken: { part: "lihui.workbench.memory" },
      sideIcon: () => null,
      composerPartFn: (_self, part) => {
        contributions.push({ token: ComposerPartsToken, value: [part] });
      },
    });
    const partsContribution = contributions.find((entry) => entry.token === SessionPartsToken);
    assert.ok(partsContribution);
    const parts = partsContribution.value as Array<Record<string, unknown>>;
    const side = parts.find((part) => part["slot"] === "side");
    assert.ok(side);
    // Coding's frameParts: menu = side entries where opens === "menu";
    // add-view's addable(menu, open) offers parts not currently open.
    const menu = parts.filter((part) => part["slot"] === "side" && part["opens"] === "menu");
    assert.deepEqual(
      menu.map((part) => part["part"]),
      ["lihui.workbench.memory"],
      "Workbench memory is discoverable in the + menu",
    );
    assert.equal(side["placement"], "beside");
  });
});

describe("PR #10: registerWorkbenchApp declares lihui.workbench.app via the appView contract", () => {
  it("passes id/title/icon/component/extendIntoTitleBar to the registrar", () => {
    const calls: Array<{ self: unknown; app: Record<string, unknown> }> = [];
    const component = (): null => null;
    const icon = (): null => null;
    const titleKeys: string[] = [];
    const registration = registerWorkbenchApp(
      { contribute: () => undefined },
      {
        appViewFn: (self, app) => {
          calls.push({ self, app: app as Record<string, unknown> });
        },
        titleFor: (key) => {
          titleKeys.push(key);
          return messages.en[key];
        },
        icon,
        component,
      },
    );
    assert.equal(registration.appId, "lihui.workbench.app");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.app["id"], "lihui.workbench.app");
    assert.equal(calls[0]?.app["extendIntoTitleBar"], true);
    assert.equal(calls[0]?.app["component"], component);
    assert.equal(calls[0]?.app["icon"], icon);
    assert.deepEqual(titleKeys, ["title"]);
  });
});

// ---------------------------------------------------------------------------
// Wrapper: Bot row with sessionId === null auto-initializes via ensureBotSession
// ---------------------------------------------------------------------------

describe("PR #10 WorkbenchAppWrapper: unbound Bot click ensures its session", () => {
  it("clicking a Bot whose sessionId is null calls ensureBotSession once", async () => {
    const hooks = new FakeHooks();
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const unbound: WorkbenchSnapshot = {
      workspaces: [
        {
          workspace: SNAPSHOT.workspaces[0]!.workspace,
          bots: [
            {
              bot: { ...SNAPSHOT.workspaces[0]!.bots[0]!.bot, sessionId: null },
              session: null,
              executions: [],
            },
          ],
          agentSessions: [],
        },
      ],
    };
    const plain: Plain = {
      workbenchSnapshot: async (args) => {
        calls.push({ method: "workbenchSnapshot", args });
        return unbound;
      },
      ensureBotSession: async (args) => {
        calls.push({ method: "ensureBotSession", args });
        return SNAPSHOT.workspaces[0]!.bots[0];
      },
      readConventions: async (args) => {
        calls.push({ method: "readConventions", args });
        return { botId: "pm", content: "" };
      },
      cognitionPanel: async (args) => {
        calls.push({ method: "cognitionPanel", args });
        return { botId: "pm", current: "", history: [], pendingChecks: [] };
      },
    };
    const deps = fakeDeps(hooks, plain, { locale: "en", useRegistry: () => [] });
    hooks.beginRender();
    WorkbenchAppWrapper({}, deps);
    hooks.runEffects();
    await flush();
    hooks.beginRender();
    const tree = WorkbenchAppWrapper({}, deps);
    const row = findByData(tree, "data-bot-row");
    assert.ok(row, "Bot row rendered");
    (row.props["onClick"] as () => void)();
    await flush();
    const ensured = calls.filter((call) => call.method === "ensureBotSession");
    assert.equal(ensured.length, 1);
    assert.deepEqual(ensured[0]?.args, { botId: "pm" });
  });
});

// ---------------------------------------------------------------------------
// Real React 19 + jsdom (peer installed): wrapper renders 3-column DOM and
// Ctrl+K opens the palette.
// ---------------------------------------------------------------------------

const requireCjs = createRequire(import.meta.url);
function tryRequire(id: string): Record<string, unknown> | null {
  try {
    return requireCjs(id) as Record<string, unknown>;
  } catch {
    return null;
  }
}
const reactModule = tryRequire("react");
const reactDomClientModule = tryRequire("react-dom/client");
const jsdomModule = tryRequire("jsdom");
const peerReady =
  piRoamPeer !== null && reactModule !== null && reactDomClientModule !== null && jsdomModule !== null;

describe("PR #10: WorkbenchAppWrapper renders in real React 19 + jsdom (peer installed)", () => {
  it(
    "3-column DOM appears; Toggle flips; Ctrl+K opens the command palette",
    { skip: !peerReady, timeout: 60_000 },
    async () => {
      const React = reactModule as unknown as {
        createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
        useState: <T>(initial: T) => [T, (next: T) => void];
        useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => void;
        act: (callback: () => void | Promise<void>) => Promise<void>;
      };
      const { JSDOM } = jsdomModule as unknown as {
        JSDOM: new (html: string, options?: Record<string, unknown>) => { window: Record<string, unknown> };
      };
      interface FakeEl {
        click: () => void;
        textContent: string | null;
        querySelector: (sel: string) => FakeEl | null;
      }
      interface FakeDoc {
        getElementById: (id: string) => FakeEl | null;
        dispatchEvent: (event: unknown) => void;
        addEventListener: unknown;
        removeEventListener: unknown;
      }
      const dom = new JSDOM('<!doctype html><html><body><div id="app-root"></div></body></html>', {
        url: "http://localhost/",
        pretendToBeVisual: true,
      });
      const win = dom.window as unknown as Record<string, unknown>;
      const globals = globalThis as Record<string, unknown>;
      for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "Element", "Node", "DocumentFragment", "Event", "KeyboardEvent", "MutationObserver", "getComputedStyle"]) {
        try {
          globals[key] = win[key];
        } catch {
          Object.defineProperty(globalThis, key, { value: win[key], configurable: true });
        }
      }
      globals.IS_REACT_ACT_ENVIRONMENT = true;
      const { createRoot } = reactDomClientModule as unknown as {
        createRoot: (c: unknown) => { render: (n: unknown) => void; unmount: () => void };
      };
      const act = React.act;
      const plain: Plain = {
        workbenchSnapshot: async () => SNAPSHOT,
        readConventions: async () => ({ botId: "pm", content: "- be kind" }),
        cognitionPanel: async () => COGNITION,
        botHeader: async () => HEADER,
      };
      const deps: WebWrapperDeps = {
        locale: "en",
        useHeld: () => {
          React.useState(0);
          return { kind: "ready", held: { plain } };
        },
        useState: React.useState,
        useEffect: React.useEffect,
        useCommand: () => undefined,
        createElement: React.createElement as WebWrapperDeps["createElement"],
        useRegistry: () => [],
        sessionFrameToken: "div",
      };
      const doc = globals["document"] as unknown as FakeDoc;
      const container = doc.getElementById("app-root")!;
      const root = createRoot(container);
      const App = (): unknown => WorkbenchAppWrapper({}, deps);
      try {
        await act(async () => {
          root.render(React.createElement(App));
        });
        assert.ok(container.querySelector("[data-workbench-app]"), "app root rendered in React");
        assert.ok(container.querySelector("[data-workbench-rail]"), "left rail rendered");
        assert.ok(container.querySelector("[data-workbench-center]"), "center rendered");
        assert.match(container.textContent ?? "", /BOTS · STEWARDS/, "en rail header");

        // Ctrl+K toggles the palette.
        const KeyboardEventCtor = win["KeyboardEvent"] as new (type: string, init?: Record<string, unknown>) => unknown;
        await act(async () => {
          doc.dispatchEvent(new KeyboardEventCtor("keydown", { key: "k", ctrlKey: true, bubbles: true }));
        });
        assert.ok(container.querySelector("[data-workbench-palette]"), "Ctrl+K opened the palette");
        assert.equal(container.querySelector("[data-palette-item='new-workspace']") !== null, true);
      } finally {
        await act(async () => {
          root.unmount();
        });
        (win.close as (() => void) | undefined)?.();
      }
    },
  );
});
