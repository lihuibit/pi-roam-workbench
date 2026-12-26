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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { messages } from "../messages.ts";
import { piRoamPeer, type BotHeaderView, type CognitionPanelView, type WorkbenchSnapshot } from "../contract.ts";
import {
  WorkbenchApp,
  delegationDisplayName,
  filterWorkbenchPaletteItems,
  formatLocalTimestamp,
  workbenchBotCountLabel,
  workbenchTimeLabel,
  initialWorkbenchAppModalValues,
  workbenchPaletteItems,
  type WorkbenchAppEnv,
  type WorkbenchAppProps,
} from "../app-ui.ts";
import { BotComposerBadge, registerWorkbenchApp, registerWorkbenchWeb } from "../ui.ts";
import { ComposerPartsToken, SessionPartsToken, WorkbenchStandaloneProvider, buildSidePartEntry, descriptorElementFactory } from "../web-host.ts";
import { BotComposerBadgeWrapper, BotSessionHeaderWrapper, WorkbenchAppWrapper, notifyWorkbenchRefresh, type WebWrapperDeps } from "../web-wrappers.ts";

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

function textWithout(node: unknown, skipAttr: string): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((child) => textWithout(child, skipAttr)).join("");
  if (isDescriptor(node)) {
    if (skipAttr in node.props) return "";
    return node.children.map((child) => textWithout(child, skipAttr)).join("");
  }
  return "";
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
              name: null,
              model: null,
              archivedAt: null,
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
    // The 中/EN segment labels are language names (bilingual by design,
    // per the prototype); all other copy must be pure English.
    assert.ok(
      !/[\u3400-\u4dbf\u4e00-\u9fff]/.test(textWithout(enTree, "data-lang-seg")),
      "en text has no Chinese characters outside the language segment",
    );
    const zhTree = WorkbenchApp(baseProps({ locale: "zh" }), baseEnv());
    const zhText = textWithout(zhTree, "data-lang-seg");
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
    const agentText = textWithout(zhAgent, "data-lang-seg");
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
    // Coding-App default: not inside the standalone Workbench App.
    // (Without this injection the real React useContext would fire
    // outside a React render in descriptor suites under the peer.)
    useContext: () => false,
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
      readLayeredConventions: async (args) => {
        calls.push({ method: "readLayeredConventions", args });
        return { botId: "pm", workspaceId: "ws-a", global: "", workspace: "", bot: "" };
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
// QA round (PR #10 follow-up): CSP-safe stylesheet, live locale switcher,
// conventions draft preservation across background refreshes.
// ---------------------------------------------------------------------------

function collectTypes(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const child of node) collectTypes(child, out);
    return out;
  }
  if (!isDescriptor(node)) return out;
  out.push(typeof node.type === "string" ? node.type : "");
  for (const child of node.children) collectTypes(child, out);
  return out;
}

describe("PR #10 QA: CSP-safe styling (no inline <style>; bundled stylesheet)", () => {
  it("presentational tree emits zero <style> elements", () => {
    const tree = WorkbenchApp(baseProps(), baseEnv());
    assert.ok(!collectTypes(tree).includes("style"), "no inline style element anywhere in the tree");
    const agentTree = WorkbenchApp(
      baseProps({
        selection: { kind: "agent", workspaceId: "ws-a", sessionRecordId: "as-1" },
        header: null,
        conventions: null,
        cognition: null,
      }),
      baseEnv(),
    );
    assert.ok(!collectTypes(agentTree).includes("style"), "agent panel also style-free");
  });

  it("workbench-app.css exists with design tokens + dark theme and is statically imported by web.tsx", () => {
    const pluginDir = join(dirname(fileURLToPath(import.meta.url)), "..");
    const cssPath = join(pluginDir, "workbench-app.css");
    assert.ok(existsSync(cssPath), "plugins/workbench/workbench-app.css exists");
    const css = readFileSync(cssPath, "utf8");
    assert.ok(css.includes("--wb-bg:"), "light design tokens present");
    assert.ok(css.includes('[data-theme="dark"]'), "dark theme rules present");
    assert.ok(css.includes(".wb-langseg"), "locale segment styles present");
    assert.ok(css.includes("268px") || css.includes(".wb-layout"), "3-column layout rules present");
    const web = readFileSync(join(pluginDir, "web.tsx"), "utf8");
    assert.ok(
      web.includes('import "./workbench-app.css";'),
      "web.tsx statically imports the stylesheet so buildFacet bundles it same-origin",
    );
    for (const file of ["web.tsx", "web-host.ts", "web-wrappers.ts", "ui.ts", "app-ui.ts"]) {
      const source = readFileSync(join(pluginDir, file), "utf8");
      assert.ok(!source.includes("<style"), `${file} has no literal <style> tag`);
      assert.ok(!/h\(\s*"style"/.test(source), `${file} creates no style element`);
    }
  });
});

describe("PR #10 QA: top-bar 中 / EN live locale switcher", () => {
  it("presentational: segment present; EN/中 buttons call onSetLocale with the active state marked", () => {
    const picks: string[] = [];
    const tree = WorkbenchApp(
      baseProps({ locale: "zh" }),
      baseEnv({ onSetLocale: (locale) => picks.push(locale) }),
    );
    assert.ok(findByData(tree, "data-lang-seg"), "language segment rendered in the top bar");
    const zhBtn = findByData(tree, "data-lang", "zh");
    const enBtn = findByData(tree, "data-lang", "en");
    assert.ok(zhBtn && enBtn, "both 中 and EN segments rendered");
    assert.equal(zhBtn.props["className"], "on", "zh segment active in zh locale");
    assert.equal(zhBtn.props["aria-pressed"], true);
    assert.equal(enBtn.props["aria-pressed"], false);
    click(enBtn);
    click(zhBtn);
    assert.deepEqual(picks, ["en", "zh"]);
  });

  it("wrapper: toggling switches ALL copy en↔zh cleanly and persists the choice to localStorage", async () => {
    const store = new Map<string, string>();
    const globals = globalThis as Record<string, unknown>;
    const prevStorage = globals["localStorage"];
    globals["localStorage"] = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    try {
      const hooks = new FakeHooks();
      const plain: Plain = {
        workbenchSnapshot: async () => SNAPSHOT,
        readLayeredConventions: async () => ({ botId: "pm", workspaceId: "ws-a", global: "", workspace: "", bot: "- be kind" }),
        cognitionPanel: async () => COGNITION,
        botHeader: async () => HEADER,
      };
      const deps = fakeDeps(hooks, plain, { locale: "zh", useRegistry: () => [] });
      const render = (): unknown => {
        hooks.beginRender();
        return WorkbenchAppWrapper({}, deps);
      };
      let tree = render();
      hooks.runEffects();
      await flush();
      tree = render();
      assert.ok(textOf(tree).includes("显示 Bot 会话"), "starts in zh");
      click(findByData(tree, "data-lang", "en"));
      tree = render();
      const enText = textWithout(tree, "data-lang-seg");
      assert.ok(enText.includes("Show Bot sessions"), "toggled to en everywhere");
      assert.ok(enText.includes("BOTS · STEWARDS"), "rail header switched");
      assert.ok(!/[\u3400-\u4dbf\u4e00-\u9fff]/.test(enText), "en copy is pure (no CJK outside the segment)");
      assert.equal(store.get("lihui.workbench.app-locale"), "en", "choice persisted");
      click(findByData(tree, "data-lang", "zh"));
      tree = render();
      assert.ok(textOf(tree).includes("显示 Bot 会话"), "toggled back to zh");
      assert.equal(store.get("lihui.workbench.app-locale"), "zh", "choice persisted again");
    } finally {
      if (prevStorage === undefined) delete globals["localStorage"];
      else globals["localStorage"] = prevStorage;
    }
  });

  it("wrapper: a stored manual choice wins over host detection when no explicit locale is set", async () => {
    const globals = globalThis as Record<string, unknown>;
    const prevStorage = globals["localStorage"];
    globals["localStorage"] = {
      getItem: (key: string) => (key === "lihui.workbench.app-locale" ? "zh" : null),
      setItem: () => undefined,
    };
    try {
      const hooks = new FakeHooks();
      const plain: Plain = {
        workbenchSnapshot: async () => SNAPSHOT,
        readLayeredConventions: async () => ({ botId: "pm", workspaceId: "ws-a", global: "", workspace: "", bot: "- be kind" }),
        cognitionPanel: async () => COGNITION,
        botHeader: async () => HEADER,
      };
      // No explicit locale and no document in Node: detection alone would
      // fall back to en; the stored zh choice must win.
      const deps = fakeDeps(hooks, plain, { useRegistry: () => [] });
      hooks.beginRender();
      WorkbenchAppWrapper({}, deps);
      hooks.runEffects();
      await flush();
      hooks.beginRender();
      const tree = WorkbenchAppWrapper({}, deps);
      assert.ok(textOf(tree).includes("显示 Bot 会话"), "stored zh choice applied on load");
    } finally {
      if (prevStorage === undefined) delete globals["localStorage"];
      else globals["localStorage"] = prevStorage;
    }
  });
});

describe("PR #10 QA: conventionsDraft preserved across background refresh; reset on bot switch / save", () => {
  it("typing survives refreshTick, clears on Bot switch, and clears after save", async () => {
    const hooks = new FakeHooks();
    const savedContent = new Map<string, string>([
      ["pm", "- pm rule"],
      ["qa", "- qa rule"],
    ]);
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const twoBots: WorkbenchSnapshot = {
      workspaces: [
        {
          workspace: SNAPSHOT.workspaces[0]!.workspace,
          bots: [
            SNAPSHOT.workspaces[0]!.bots[0]!,
            {
              bot: { ...SNAPSHOT.workspaces[0]!.bots[0]!.bot, botId: "qa", name: "QA", sessionId: "sess-qa" },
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
        return twoBots;
      },
      readLayeredConventions: async (args) => {
        calls.push({ method: "readLayeredConventions", args });
        const botId = String(args["botId"]);
        return {
          botId,
          workspaceId: "ws-a",
          global: "",
          workspace: "",
          bot: savedContent.get(botId) ?? "",
        };
      },
      cognitionPanel: async () => COGNITION,
      botHeader: async () => HEADER,
      saveLayerConventions: async (args) => {
        calls.push({ method: "saveLayerConventions", args });
        if (args["layer"] === "bot") savedContent.set(String(args["botId"]), String(args["content"]));
        return { botId: args["botId"], workspaceId: "ws-a", layer: args["layer"], content: args["content"], eventId: 7 };
      },
    };
    const deps = fakeDeps(hooks, plain, { locale: "en", useRegistry: () => [] });
    const render = (): unknown => {
      hooks.beginRender();
      return WorkbenchAppWrapper({}, deps);
    };
    const settle = async (): Promise<void> => {
      hooks.runEffects();
      await flush();
    };
    const editorValue = (tree: unknown): unknown => {
      const editor = findByData(tree, "data-conventions-editor");
      assert.ok(editor, "conventions editor rendered");
      return editor.props["value"];
    };
    const typeInEditor = (tree: unknown, value: string): void => {
      const editor = findByData(tree, "data-conventions-editor");
      assert.ok(editor, "conventions editor rendered for typing");
      (editor.props["onChange"] as (e: unknown) => void)({ target: { value } });
    };

    render();
    await settle();
    let tree = render();
    // Open Memory → Conventions sub-tab.
    click(findByData(tree, "data-insp-tab", "memory"));
    tree = render();
    click(findByData(tree, "data-mem-tab", "conv"));
    tree = render();
    await settle();
    tree = render();
    assert.equal(editorValue(tree), "- pm rule", "editor starts from loaded conventions");
    typeInEditor(tree, "- typing in progress");
    tree = render();
    assert.equal(editorValue(tree), "- typing in progress", "draft bound while typing");

    // Background refresh (another wrapper saved / steward tick): must NOT
    // clobber the in-progress draft.
    notifyWorkbenchRefresh();
    tree = render();
    await settle();
    tree = render();
    assert.equal(editorValue(tree), "- typing in progress", "draft preserved across refreshTick");

    // Switching Bots clears the draft (it belonged to PM).
    click(findByData(tree, "data-bot-row", "qa"));
    tree = render();
    await settle();
    tree = render();
    assert.equal(editorValue(tree), "- qa rule", "draft cleared on Bot switch; QA content shown");

    // Typing then saving clears the draft back to the saved content.
    typeInEditor(tree, "- qa edit");
    tree = render();
    assert.equal(editorValue(tree), "- qa edit");
    click(findByData(tree, "data-act-save-conventions"));
    tree = render();
    await settle();
    tree = render();
    assert.equal(editorValue(tree), "- qa edit", "after save the editor shows the saved content (draft cleared)");
    // Proof the draft was cleared (not merely equal to the saved text):
    // an external change to the stored conventions becomes visible.
    savedContent.set("qa", "- qa rule v2");
    notifyWorkbenchRefresh();
    tree = render();
    await settle();
    tree = render();
    assert.equal(editorValue(tree), "- qa rule v2", "post-save external change visible (draft cleared)");
    const saveCalls = calls.filter((call) => call.method === "saveLayerConventions");
    assert.deepEqual(
      saveCalls.map((call) => call.args),
      [{ botId: "qa", layer: "bot", content: "- qa edit" }],
    );
  });
});



// ---------------------------------------------------------------------------
// QA round 2: standalone context suppression, Elanor-scoped dark theme,
// titlebar-end clearance, placed-frame chrome hiding, toast copy.
// ---------------------------------------------------------------------------

describe("PR #10 QA R2: WorkbenchStandaloneContext suppresses duplicated Coding panels", () => {
  const r2plain = (): Plain => ({
    botHeader: async () => HEADER,
    readLayeredConventions: async () => ({ botId: "pm", workspaceId: "ws-a", global: "", workspace: "", bot: "- be kind" }),
    cognitionPanel: async () => COGNITION,
    workbenchSnapshot: async () => SNAPSHOT,
  });

  it("BotSessionHeaderWrapper and BotComposerBadgeWrapper render null when the context is true", async () => {
    const hooks = new FakeHooks();
    const deps = fakeDeps(hooks, r2plain(), {
      locale: "en",
      useContext: () => true,
      useSessionSide: () => ({ open: () => undefined }),
      useRegistry: () => [],
    });
    hooks.beginRender();
    const header = BotSessionHeaderWrapper({ session: "sess-pm", conversation: "conv-1" }, deps);
    assert.equal(header, null, "Bot header item suppressed inside the standalone app");
    hooks.beginRender();
    const badge = BotComposerBadgeWrapper({ where: { session: "sess-pm" } }, deps);
    assert.equal(badge, null, "composer badge suppressed inside the standalone app");
  });

  it("both wrappers still render normally when the context is false (Coding App)", async () => {
    const hooks = new FakeHooks();
    const deps = fakeDeps(hooks, r2plain(), {
      locale: "en",
      useContext: () => false,
      useSessionSide: () => ({ open: () => undefined }),
      useRegistry: () => [],
    });
    hooks.beginRender();
    BotSessionHeaderWrapper({ session: "sess-pm", conversation: "conv-1" }, deps);
    hooks.runEffects();
    await flush();
    hooks.beginRender();
    const header = BotSessionHeaderWrapper({ session: "sess-pm", conversation: "conv-1" }, deps);
    assert.ok(findByData(header, "data-bot-header"), "Bot header renders in Coding App context");

    hooks.beginRender();
    BotComposerBadgeWrapper({ where: { session: "sess-pm" } }, deps);
    hooks.runEffects();
    await flush();
    hooks.beginRender();
    const badge = BotComposerBadgeWrapper({ where: { session: "sess-pm" } }, deps);
    assert.ok(findByData(badge, "data-bot-composer-badge"), "badge renders in Coding App context");
  });

  it("WorkbenchAppWrapper-rooted tree carries the standalone provider with value true", async () => {
    const hooks = new FakeHooks();
    const deps = fakeDeps(hooks, r2plain(), { locale: "en", useRegistry: () => [] });
    hooks.beginRender();
    const tree = WorkbenchAppWrapper({}, deps) as Descriptor;
    assert.equal(tree.type, WorkbenchStandaloneProvider, "app tree root is the standalone provider");
    assert.equal(tree.props["value"], true, "provider value is true");
    assert.ok(findByData(tree, "data-workbench-app"), "app renders below the provider");
  });
});

describe("PR #10 QA R2: stylesheet scopes Elanor themes, reserves titlebar end, hides frame chrome", () => {
  it("workbench-app.css carries the round-2 rules", () => {
    const cssPath = join(dirname(fileURLToPath(import.meta.url)), "..", "workbench-app.css");
    const css = readFileSync(cssPath, "utf8");
    // Elanor semantic tokens scoped to BOTH Workbench themes so the
    // embedded placed SessionFrame (transcript, fades, composer)
    // follows the app theme, with native color-scheme to match.
    assert.match(css, /\.wb-app\[data-theme="dark"\]\{color-scheme:dark;[^}]*--semantic-color-text-primary:/);
    assert.match(css, /\.wb-app\[data-theme="light"\]\{color-scheme:light;[^}]*--semantic-color-text-primary:/);
    assert.ok(css.includes("--semantic-color-background-canvas"), "canvas/background tokens scoped");
    // Titlebar-end clearance for host chrome (Box pill/window controls).
    assert.ok(css.includes("padding-right:calc(var(--titlebar-end-inset,128px) + 12px)"), "titlebar end clearance");
    assert.ok(css.includes(".wb-titlebar"), "clearance applies to the app titlebar");
    // Placed-frame chrome: its own header row (raw session names) and our
    // memory pane cell are hidden inside the frame host.
    assert.ok(css.includes(".wb-session-frame-host [data-coding-session-header]"), "placed frame header hidden");
    assert.ok(css.includes(".wb-session-frame-host [data-coding-header-item]"), "frame header items hidden");
    assert.ok(
      css.includes('.wb-session-frame-host [data-coding-view="lihui.workbench.memory"]'),
      "memory pane cell hidden inside the standalone frame",
    );
  });

  it("app root carries wb-root alias and the native host carries wb-session-frame-host", () => {
    const tree = WorkbenchApp(baseProps({ nativeView: "native-stub" }), baseEnv());
    const root = findByData(tree, "data-workbench-app");
    assert.ok(root);
    assert.match(String(root.props["className"]), /(^| )wb-root( |$)/, "wb-root class present for theme scoping");
    const host = findByData(tree, "data-native-view-host");
    assert.ok(host);
    assert.match(String(host.props["className"]), /wb-session-frame-host/, "frame host class present");
  });
});

describe("PR #10 QA R2: created-session toast copy never duplicates 会话/Session", () => {
  async function submitNewAgentSession(locale: "zh" | "en", title: string | null): Promise<string> {
    const hooks = new FakeHooks();
    const plain: Plain = {
      workbenchSnapshot: async () => SNAPSHOT,
      createWorkspaceAgentSession: async () => ({
        sessionRecordId: "as-new",
        workspaceId: "ws-a",
        sessionId: "sess-new",
        title,
        status: "active",
        createdAt: 1_700_000_100_000,
        handedOffToBotId: null,
      }),
      readLayeredConventions: async () => ({ botId: "pm", workspaceId: "ws-a", global: "", workspace: "", bot: "- be kind" }),
      cognitionPanel: async () => COGNITION,
      botHeader: async () => HEADER,
    };
    const deps = fakeDeps(hooks, plain, { locale, useRegistry: () => [] });
    const render = (): unknown => {
      hooks.beginRender();
      return WorkbenchAppWrapper({}, deps);
    };
    render();
    hooks.runEffects();
    await flush();
    let tree = render();
    click(findByData(tree, "data-new-agent-session", "ws-a"));
    tree = render();
    click(findByData(tree, "data-modal-submit"));
    await flush();
    tree = render();
    hooks.runEffects();
    await flush();
    tree = render();
    return textOf(tree);
  }

  it("zh untitled: 已新建 Agent 会话 with no 会话 会话 duplication", async () => {
    const text = await submitNewAgentSession("zh", null);
    assert.ok(text.includes("已新建 Agent 会话"), "zh toast uses the Agent Session phrasing");
    assert.ok(!text.includes("会话 会话"), "no duplicated 会话 in the toast");
  });

  it("en untitled: Created Agent Session with no Session Session duplication", async () => {
    const text = await submitNewAgentSession("en", null);
    assert.ok(text.includes("Created Agent Session"), "en toast uses the Agent Session phrasing");
    assert.ok(!text.includes("Session Session"), "no duplicated Session in the toast");
  });

  it("titled sessions append the user title once", async () => {
    const zhText = await submitNewAgentSession("zh", "Fix login");
    assert.ok(zhText.includes("已新建 Agent 会话: Fix login"), "zh toast carries the title once");
    assert.ok(!zhText.includes("会话 会话"), "no duplication with a title either");
  });
});



// ---------------------------------------------------------------------------
// QA round 3 polish (Tavi): archive confirmation + navigation, workspace
// create/row behavior, composer-badge hiding, local timestamps, Session
// Info dedupe, Bot-count pluralization + nowrap toggle.
// ---------------------------------------------------------------------------

describe("PR #10 QA R3 (items 4+5+6): local time, Session Info dedupe, Bot pluralization", () => {
  it("formatLocalTimestamp renders local YYYY-MM-DD HH:mm and falls back raw on garbage", () => {
    const iso = "2026-12-25T10:31:20.723Z";
    const formatted = formatLocalTimestamp(iso);
    assert.match(formatted, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.ok(!formatted.includes("T"), "no raw ISO T separator");
    const d = new Date(iso);
    const pad = (n: number): string => String(n).padStart(2, "0");
    assert.equal(formatted, `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`);
    assert.match(formatLocalTimestamp(1_700_000_100_000), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.equal(formatLocalTimestamp("not-a-date"), "not-a-date");
  });

  it("Session Info shows local time, 基本信息/Details once each (zh + en)", () => {
    const agentProps = (locale: "zh" | "en"): WorkbenchAppProps =>
      baseProps({
        locale,
        selection: { kind: "agent", workspaceId: "ws-a", sessionRecordId: "as-1" },
        header: null,
        conventions: null,
        cognition: null,
      });
    const zhText = textOf(WorkbenchApp(agentProps("zh"), baseEnv()));
    assert.equal(zhText.split("会话信息").length - 1, 1, "会话信息 appears exactly once (inspector header)");
    assert.ok(zhText.includes("基本信息"), "inner card heading is 基本信息");
    assert.ok(!/T\d{2}:\d{2}:\d{2}/.test(zhText), "no raw UTC ISO timestamp in Session Info");
    assert.ok(zhText.includes(formatLocalTimestamp(SNAPSHOT.workspaces[0]!.agentSessions[0]!.createdAt)), "local time rendered");

    const enText = textOf(WorkbenchApp(agentProps("en"), { ...baseEnv(), locale: "en" }));
    assert.equal(enText.split("Session Info").length - 1, 1, "Session Info appears exactly once");
    assert.ok(enText.includes("Details"), "inner card heading is Details");
  });

  it("Bot count pluralizes in English (0 Bots / 1 Bot / 2 Bots), unit form in Chinese", () => {
    assert.equal(workbenchBotCountLabel(0, messages.en), "0 Bots");
    assert.equal(workbenchBotCountLabel(1, messages.en), "1 Bot");
    assert.equal(workbenchBotCountLabel(2, messages.en), "2 Bots");
    assert.equal(workbenchBotCountLabel(1, messages.zh), "1 个 Bot");
    assert.equal(workbenchBotCountLabel(3, messages.zh), "3 个 Bot");

    const withBots = (n: number): WorkbenchSnapshot => ({
      workspaces: [
        {
          workspace: SNAPSHOT.workspaces[0]!.workspace,
          bots: SNAPSHOT.workspaces[0]!.bots[0]!.bot.botId === "pm" && n > 0
            ? Array.from({ length: n }, (_, i) => ({
                bot: { ...SNAPSHOT.workspaces[0]!.bots[0]!.bot, botId: `bot-${i}` },
                session: null,
                executions: [],
              }))
            : [],
          agentSessions: [],
        },
      ],
    });
    for (const [n, label] of [[0, "0 Bots"], [1, "1 Bot"], [2, "2 Bots"]] as const) {
      const text = textOf(WorkbenchApp(baseProps({ locale: "en", snapshot: withBots(n) }), { ...baseEnv(), locale: "en" }));
      assert.ok(text.includes(label), `rail shows ${label}`);
      assert.ok(!text.includes("1 Bots"), "never the broken plural");
    }
  });

  it("stylesheet keeps the rail toggle label on one line (nowrap + flex-shrink 0)", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "workbench-app.css"), "utf8");
    assert.match(css, /\.wb-bot-toggle\{[^}]*white-space:nowrap;flex-shrink:0/);
  });
});

describe("PR #10 QA R3 (item 3): composer badge marker + standalone CSS hide", () => {
  it("BotComposerBadge root carries data-workbench-composer-badge=true; CSS hides it in the frame host", () => {
    const badge = BotComposerBadge(
      { session: "sess-pm", header: HEADER },
      { h: descriptorElementFactory, locale: "en" },
    );
    assert.ok(findByData(badge, "data-workbench-composer-badge", "true"), "badge root marked");
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "workbench-app.css"), "utf8");
    assert.ok(
      css.includes(".wb-session-frame-host [data-workbench-composer-badge]{display:none!important}"),
      "standalone app hides the duplicate composer badge strip",
    );
  });
});

describe("PR #10 QA R3 (items 1+2): archive confirmation/navigation and workspace select/create behavior", () => {
  interface FakeAgent {
    sessionRecordId: string;
    title: string;
  }

  function makeWorld(initialAgents: FakeAgent[]) {
    let agents = [...initialAgents];
    let betaCreated = false;
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const snapshot = (): WorkbenchSnapshot => ({
      workspaces: [
        ...(betaCreated
          ? [
              {
                workspace: { workspaceId: "beta", name: "Beta", dir: "/tmp/beta", defaultDevModel: null, defaultReviewModel: null, agentsMdPath: null },
                bots: [],
                agentSessions: [],
              },
            ]
          : []),
        {
          workspace: SNAPSHOT.workspaces[0]!.workspace,
          bots: [SNAPSHOT.workspaces[0]!.bots[0]!],
          agentSessions: agents.map((a) => ({
            sessionRecordId: a.sessionRecordId,
            workspaceId: "ws-a",
            sessionId: `sess-${a.sessionRecordId}`,
            title: a.title,
            status: "active" as const,
            createdAt: 1_700_000_100_000,
            handedOffToBotId: null,
          })),
        },
      ],
    });
    const plain: Plain = {
      workbenchSnapshot: async (args) => {
        calls.push({ method: "workbenchSnapshot", args });
        return snapshot();
      },
      readLayeredConventions: async (args) => {
        calls.push({ method: "readLayeredConventions", args });
        return { botId: String(args["botId"] ?? "pm"), workspaceId: "ws-a", global: "", workspace: "", bot: "- rule" };
        },
      cognitionPanel: async () => COGNITION,
      botHeader: async () => HEADER,
      archiveWorkspaceAgentSession: async (args) => {
        calls.push({ method: "archiveWorkspaceAgentSession", args });
        const id = String(args["sessionRecordId"]);
        agents = agents.filter((a) => a.sessionRecordId !== id);
        return { sessionRecordId: id, workspaceId: "ws-a", sessionId: null, title: null, status: "archived", createdAt: 1, handedOffToBotId: null };
      },
      createWorkspace: async (args) => {
        calls.push({ method: "createWorkspace", args });
        betaCreated = true;
        return { workspaceId: "beta", name: "Beta", dir: "/tmp/beta", defaultDevModel: null, defaultReviewModel: null, agentsMdPath: null };
      },
    };
    return { plain, calls, snapshot, agentCount: () => agents.length };
  }

  it("archive asks first (no RPC), cancel backs out; confirm archives, stays in workspace, resets to Chat", async () => {
    const world = makeWorld([
      { sessionRecordId: "as-1", title: "First" },
      { sessionRecordId: "as-2", title: "Second" },
    ]);
    const hooks = new FakeHooks();
    const deps = fakeDeps(hooks, world.plain, { locale: "en", useRegistry: () => [] });
    const render = (): unknown => {
      hooks.beginRender();
      return WorkbenchAppWrapper({}, deps);
    };
    const settle = async (): Promise<void> => {
      hooks.runEffects();
      await flush();
    };
    const archiveCalls = (): number =>
      world.calls.filter((c) => c.method === "archiveWorkspaceAgentSession").length;

    render();
    await settle();
    let tree = render();
    click(findByData(tree, "data-agent-session-row", "as-1"));
    tree = render();
    await settle();
    tree = render();
    // Move to Files mode so the reset to Chat is observable.
    click(findByData(tree, "data-mode", "files"));
    tree = render();
    assert.match(String(findByData(tree, "data-mode", "files")?.props["className"] ?? ""), /(^| )on( |$)/, "files mode active");

    // First click only arms the confirmation.
    click(findByData(tree, "data-act-archive-agent-session", "as-1"));
    tree = render();
    assert.equal(archiveCalls(), 0, "no archive RPC before confirmation");
    assert.ok(findByData(tree, "data-archive-confirm"), "inline confirmation shown");
    assert.ok(textOf(tree).includes("Archive this session?"), "confirmation question copy");
    // Cancel backs out cleanly.
    click(findByData(tree, "data-act-archive-cancel", "as-1"));
    tree = render();
    assert.equal(findByData(tree, "data-archive-confirm"), null, "confirmation dismissed on cancel");
    assert.equal(archiveCalls(), 0, "still no RPC after cancel");

    // Confirm: RPC fires once, lands on the next session in the SAME
    // workspace, tab back to Chat.
    click(findByData(tree, "data-act-archive-agent-session", "as-1"));
    tree = render();
    click(findByData(tree, "data-act-archive-confirm", "as-1"));
    await settle();
    tree = render();
    await settle();
    tree = render();
    assert.equal(archiveCalls(), 1, "archive RPC fired exactly once after confirm");
    assert.deepEqual(
      world.calls.filter((c) => c.method === "archiveWorkspaceAgentSession").map((c) => c.args),
      [{ sessionRecordId: "as-1" }],
    );
    assert.ok(findByData(tree, "data-act-archive-agent-session", "as-2"), "next session in same workspace selected");
    assert.match(String(findByData(tree, "data-mode", "chat")?.props["className"] ?? ""), /(^| )on( |$)/, "centre reset to Chat");

    // Archive the last session too: workspace empty/overview state, still Chat.
    click(findByData(tree, "data-act-archive-agent-session", "as-2"));
    tree = render();
    click(findByData(tree, "data-act-archive-confirm", "as-2"));
    await settle();
    tree = render();
    await settle();
    tree = render();
    assert.equal(archiveCalls(), 2);
    assert.ok(findByData(tree, "data-workspace-overview"), "workspace overview shown (no jump to a Bot)");
    assert.equal(findByData(tree, "data-insp-tab"), null, "no Bot inspector tabs in workspace overview");
    assert.ok(textOf(tree).includes("Alpha"), "still in the same workspace");
    assert.match(String(findByData(tree, "data-mode", "chat")?.props["className"] ?? ""), /(^| )on( |$)/, "still Chat after archiving the last session");
  });

  it("creating a workspace selects it without opening New Session; workspace row click does not jump to a Bot", async () => {
    const world = makeWorld([{ sessionRecordId: "as-1", title: "First" }]);
    const hooks = new FakeHooks();
    const deps = fakeDeps(hooks, world.plain, { locale: "en", useRegistry: () => [] });
    const render = (): unknown => {
      hooks.beginRender();
      return WorkbenchAppWrapper({}, deps);
    };
    const settle = async (): Promise<void> => {
      hooks.runEffects();
      await flush();
    };
    const setField = (tree: unknown, field: string, value: string): void => {
      const input = findByData(tree, "data-modal-field", field);
      assert.ok(input, `modal field ${field} present`);
      (input.props["onChange"] as (e: unknown) => void)({ target: { value } });
    };

    render();
    await settle();
    let tree = render();
    click(findByData(tree, "data-act-new-workspace-foot"));
    tree = render();
    setField(tree, "workspaceName", "Beta");
    tree = render();
    setField(tree, "workspaceDir", "/tmp/beta");
    tree = render();
    click(findByData(tree, "data-modal-submit"));
    await settle();
    tree = render();
    await settle();
    tree = render();
    assert.equal(world.calls.filter((c) => c.method === "createWorkspace").length, 1, "workspace created");
    assert.equal(findByData(tree, "data-workbench-modal"), null, "no modal left open after creation");
    assert.equal(findByData(tree, "data-modal-field", "sessionTitle"), null, "New Session modal NOT popped open");
    assert.ok(findByData(tree, "data-workspace-overview"), "new workspace selected (overview shown)");

    // Row click: focus ws-a without jumping into its Bot.
    click(findByData(tree, "data-workspace-row", "ws-a"));
    tree = render();
    await settle();
    tree = render();
    assert.ok(findByData(tree, "data-workspace-overview"), "workspace row click shows workspace overview");
    assert.equal(findByData(tree, "data-insp-tab"), null, "did not jump into the Bot inspector");
    assert.ok(textOf(tree).includes("Alpha"), "workspace context shown");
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
        readLayeredConventions: async () => ({ botId: "pm", workspaceId: "ws-a", global: "", workspace: "", bot: "- be kind" }),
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

// ---------------------------------------------------------------------------
// PR #11: profile editor + three-layer conventions in the Memory tab
// ---------------------------------------------------------------------------

describe("PR #11: standalone app profile + layered conventions editor", () => {
  const layered = {
    botId: "pm",
    workspaceId: "ws-a",
    global: "- 全局约定 G\n",
    workspace: "- 工作区约定 W\n",
    bot: "- 本 Bot 约定 B\n",
  };

  it("renders profile editor and layer selector; layer click + save route the selected layer", () => {
    const layerClicks: string[] = [];
    const saves: Array<{ botId: string; content: string }> = [];
    const profileSaves: Array<{ botId: string; input: { name?: string; profile?: string } }> = [];
    const env = baseEnv({
      onConventionLayer: (layer) => layerClicks.push(layer),
      onSaveConventions: (botId, content) => saves.push({ botId, content }),
      onSaveBotProfile: (botId, input) => profileSaves.push({ botId, input }),
    });
    const tree = WorkbenchApp(
      baseProps({
        inspTab: "memory",
        memTab: "conv",
        layered,
        conventionLayer: "workspace",
        conventionsDraft: "- 工作区约定 W edit\n",
      }),
      env,
    );
    // Profile editor seeded from the Bot record (name PM, role steward).
    const nameInput = findByData(tree, "data-profile-name");
    assert.ok(nameInput, "profile name input rendered");
    assert.equal(nameInput.props["value"], "PM");
    const profileEditor = findByData(tree, "data-profile-editor");
    assert.ok(profileEditor, "profile textarea rendered");
    assert.equal(profileEditor.props["value"], "steward");
    // Layer selector: three layers, workspace selected, workspace file path shown.
    for (const layer of ["global", "workspace", "bot"]) {
      assert.ok(findByData(tree, "data-conv-layer", layer), `${layer} pill rendered`);
    }
    assert.match(textOf(tree), /workspaces\/ws-a\/conventions\.md/);
    const editor = findByData(tree, "data-conventions-editor");
    assert.equal(editor?.props["value"], "- 工作区约定 W edit\n", "editor shows the selected layer's draft");
    click(findByData(tree, "data-conv-layer", "global"));
    assert.deepEqual(layerClicks, ["global"]);
    click(findByData(tree, "data-act-save-conventions"));
    assert.deepEqual(saves, [{ botId: "pm", content: "- 工作区约定 W edit\n" }]);
    // Profile save is disabled until a draft differs; with a draft it sends name+profile only.
    const profileSave = findByData(tree, "data-act-save-profile");
    assert.ok(profileSave, "save-profile button rendered");
    assert.equal(profileSave.props["disabled"], true, "profile save disabled while clean");
    const dirty = WorkbenchApp(
      baseProps({
        inspTab: "memory",
        memTab: "conv",
        layered,
        profileDraft: "新的简介",
      }),
      env,
    );
    click(findByData(dirty, "data-act-save-profile"));
    assert.deepEqual(profileSaves, [{ botId: "pm", input: { name: "PM", profile: "新的简介" } }]);
  });

  it("new-Bot modal carries a profile field bound to modalValues.botProfile", () => {
    const fields: Array<[string, string]> = [];
    const env = baseEnv({
      onModalField: (field, value) => fields.push([field, value]),
    });
    const tree = WorkbenchApp(
      baseProps({
        modal: { kind: "newBot", mode: "existing" },
        modalValues: { ...initialWorkbenchAppModalValues, botName: "Arch", botProfile: "负责派活" },
      }),
      env,
    );
    const profile = findByData(tree, "data-modal-field", "botProfile");
    assert.ok(profile, "botProfile modal field rendered");
    assert.equal(profile.props["value"], "负责派活");
    (profile.props["onChange"] as (e: unknown) => void)({ target: { value: "改后的简介" } });
    assert.deepEqual(fields, [["botProfile", "改后的简介"]]);
  });
});

// ---------------------------------------------------------------------------
// PR #19: sub-agent names, archiving UI (sidebar, breadcrumb, header,
// task cards, inline confirmation, archived section)
// ---------------------------------------------------------------------------

function findByClass(node: unknown, className: string): Descriptor | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByClass(child, className);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isDescriptor(node)) return null;
  if (node.props["className"] === className) return node;
  for (const child of node.children) {
    const found = findByClass(child, className);
    if (found !== null) return found;
  }
  return null;
}

function findSpanByText(node: unknown, text: string): Descriptor | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findSpanByText(child, text);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isDescriptor(node)) return null;
  if (node.type === "span" && textOf(node) === text) return node;
  for (const child of node.children) {
    const found = findSpanByText(child, text);
    if (found !== null) return found;
  }
  return null;
}

const PR19_NAMED_ID = "exec-a030c704deadbeef";
const PR19_RUNNING_ID = "exec-bbbbbbbbbbbbbbb";
const PR19_ARCHIVED_ID = "exec-ccccccccccccccc";

function pr19Snapshot(executions: WorkbenchSnapshot["workspaces"][number]["bots"][number]["executions"]): WorkbenchSnapshot {
  const base = SNAPSHOT.workspaces[0]!;
  return {
    workspaces: [
      {
        workspace: base.workspace,
        bots: [{ bot: base.bots[0]!.bot, session: null, executions }],
        agentSessions: [],
      },
    ],
  };
}

function pr19Executions(): WorkbenchSnapshot["workspaces"][number]["bots"][number]["executions"] {
  return [
    {
      execId: PR19_NAMED_ID,
      execSession: "sess-w-named",
      role: "dev",
      status: "done",
      delivered: true,
      createdAt: 1_700_000_200_000,
      endedAt: 1_700_000_250_000,
      name: "月度预算开发",
      model: "e699d1ae-2b95-52c9-b40d-5dc12ecea75e/workbuddy/hy4.1-flash",
      archivedAt: null,
    },
    {
      execId: PR19_RUNNING_ID,
      execSession: "sess-w-run",
      role: "research",
      status: "running",
      delivered: false,
      createdAt: 1_700_000_100_000,
      endedAt: null,
      name: null,
      model: null,
      archivedAt: null,
    },
    {
      execId: PR19_ARCHIVED_ID,
      execSession: "sess-w-old",
      role: "review",
      status: "done",
      delivered: true,
      createdAt: 1_700_000_000_000,
      endedAt: 1_700_000_150_000,
      name: "旧子 Agent",
      model: "acme/old-model",
      archivedAt: 1_700_000_300_000,
    },
  ];
}

describe("PR #19 UI: sub-agent names + archiving", () => {
  it("delegationDisplayName: trimmed name wins, else execId", () => {
    assert.equal(delegationDisplayName({ name: "  Named  ", execId: "exec-1" }), "Named");
    assert.equal(delegationDisplayName({ name: null, execId: "exec-1" }), "exec-1");
    assert.equal(delegationDisplayName({ name: "   ", execId: "exec-1" }), "exec-1");
    assert.equal(delegationDisplayName({ execId: "exec-1" }), "exec-1");
  });

  it("sidebar under Bot: display names, execId in title, named rows drop mono, archived hidden", () => {
    const tree = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "bot", botId: "pm" },
        expandedBots: ["pm"],
      }),
      baseEnv(),
    );
    const namedRow = findByData(tree, "data-worker-row", PR19_NAMED_ID);
    assert.ok(namedRow, "named worker row rendered");
    assert.equal(namedRow.props["title"], `月度预算开发 · ${PR19_NAMED_ID}`);
    assert.ok(textOf(namedRow).includes("月度预算开发"));
    const namedSpan = findSpanByText(namedRow, "月度预算开发");
    assert.ok(namedSpan);
    assert.ok(!(namedSpan.props["className"] as string).includes("mono"), "named rows drop the mono look");

    const runningRow = findByData(tree, "data-worker-row", PR19_RUNNING_ID);
    assert.ok(runningRow);
    assert.equal(runningRow.props["title"], PR19_RUNNING_ID);
    assert.ok(textOf(runningRow).includes(PR19_RUNNING_ID));

    assert.equal(findByData(tree, "data-worker-row", PR19_ARCHIVED_ID), null, "archived hidden under Bot");
    assert.ok(findByData(tree, "data-toggle-workers", "pm"), "chevron shown with unarchived executions");
  });

  it("sidebar under Workspace: display name + source-Bot tag; archived hidden; chevron absent when only archived", () => {
    const tree = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "bot", botId: "pm" },
        showBotSessions: true,
      }),
      baseEnv(),
    );
    const row = findByData(tree, "data-worker-session-row", PR19_NAMED_ID);
    assert.ok(row, "worker session row rendered");
    assert.ok(textOf(row).includes("月度预算开发"));
    assert.equal(row.props["title"], `月度预算开发 · ${PR19_NAMED_ID}`);
    assert.ok(findByClass(row, "wb-src-tag"), "source-Bot tag kept");
    assert.equal(findByData(tree, "data-worker-session-row", PR19_ARCHIVED_ID), null);

    const onlyArchived = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions().filter((e) => e.archivedAt != null)),
        selection: { kind: "bot", botId: "pm" },
        expandedBots: ["pm"],
      }),
      baseEnv(),
    );
    assert.equal(findByData(onlyArchived, "data-toggle-workers", "pm"), null, "no chevron without unarchived executions");
    assert.equal(findByData(onlyArchived, "data-worker-row"), null);
  });

  it("breadcrumb + center header show the display name; header title carries execId", () => {
    const tree = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "worker", botId: "pm", execId: PR19_NAMED_ID },
      }),
      baseEnv(),
    );
    const crumb = findByData(tree, "data-workbench-crumb");
    assert.ok(crumb);
    assert.ok(textOf(crumb).includes("月度预算开发"), "breadcrumb uses display name");
    const title = findByClass(tree, "wb-ctx-title");
    assert.ok(title);
    assert.equal(textOf(title), "月度预算开发");
    assert.equal(title.props["title"], `月度预算开发 · ${PR19_NAMED_ID}`);
  });

  it("task cards: title, role·status·model line (UUID-stripped), short id in meta when named, archive button only on terminal", () => {
    const tree = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "bot", botId: "pm" },
        inspTab: "tasks",
      }),
      baseEnv(),
    );
    const namedCard = findByData(tree, "data-task", PR19_NAMED_ID);
    assert.ok(namedCard);
    const namedText = textOf(namedCard);
    assert.ok(namedText.includes("月度预算开发"), "card title is the display name");
    assert.ok(namedText.includes("dev · 已完成 · workbuddy/hy4.1-flash"), "second line role·status·formatted model");
    assert.ok(namedText.includes(PR19_NAMED_ID.slice(0, 13)), "short exec id shown in meta when named");
    assert.ok(findByData(namedCard, "data-act-archive-worker", PR19_NAMED_ID), "archive button on terminal card");
    assert.ok(findByData(namedCard, "data-act-open-worker", PR19_NAMED_ID));

    const runningCard = findByData(tree, "data-task", PR19_RUNNING_ID);
    assert.ok(runningCard);
    const runningText = textOf(runningCard);
    assert.ok(runningText.includes("research · 运行中"));
    assert.doesNotMatch(runningText, /· null/, "absent model never renders null");
    assert.equal(findByData(runningCard, "data-act-archive-worker", PR19_RUNNING_ID), null, "no archive button while active");
    assert.ok(findByData(runningCard, "data-act-cancel-worker", PR19_RUNNING_ID), "active cards keep cancel");

    assert.equal(findByData(tree, "data-task", PR19_ARCHIVED_ID), null, "archived excluded from active groups when collapsed");
  });

  it("tasks badge counts unarchived only; archived section collapsed by default, expands with 查看 / 接管 (zh + en)", () => {
    const collapsed = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "bot", botId: "pm" },
        inspTab: "tasks",
      }),
      baseEnv(),
    );
    const tab = findByData(collapsed, "data-insp-tab", "tasks");
    assert.ok(tab);
    assert.equal(textOf(findByClass(tab, "wb-n")), "2", "badge counts unarchived executions only");
    const toggle = findByData(collapsed, "data-archived-tasks-toggle");
    assert.ok(toggle, "archived section header rendered");
    assert.equal(toggle.props["aria-expanded"], false, "collapsed by default");
    assert.ok(textOf(toggle).includes(`已归档 (1)`));

    const expanded = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "bot", botId: "pm" },
        inspTab: "tasks",
        archivedTasksExpanded: true,
        locale: "en",
      }),
      baseEnv({ locale: "en" }),
    );
    const enToggle = findByData(expanded, "data-archived-tasks-toggle");
    assert.ok(enToggle);
    assert.equal(enToggle.props["aria-expanded"], true);
    assert.ok(textOf(enToggle).includes("Archived (1)"));
    const archivedCard = findByData(expanded, "data-task", PR19_ARCHIVED_ID);
    assert.ok(archivedCard, "archived card rendered when expanded");
    assert.ok((archivedCard.props["className"] as string).includes("archived"));
    const archivedText = textOf(archivedCard);
    assert.ok(archivedText.includes("旧子 Agent"));
    assert.ok(archivedText.includes("acme/old-model"));
    // PR #20: archived cards show completion (endedAt), not archive time.
    assert.ok(
      archivedText.includes(workbenchTimeLabel(1_700_000_150_000)),
      "archived card renders endedAt (completion time)",
    );
    assert.ok(
      !archivedText.includes(workbenchTimeLabel(1_700_000_300_000)),
      "archived card must not render archivedAt",
    );
    assert.ok(findByData(archivedCard, "data-act-open-worker", PR19_ARCHIVED_ID), "查看 / 接管 present (en: View / Take over)");
    assert.equal(findByData(archivedCard, "data-act-archive-worker", PR19_ARCHIVED_ID), null, "no archive button on archived cards");
  });

  it("inline two-step confirmation: arm -> question + confirm/cancel (zh + en), handlers fire", () => {
    const armed: Array<[string, string]> = [];
    const confirmed: Array<[string, string]> = [];
    let cancels = 0;
    const env = baseEnv({
      onArchiveDelegation: (botId, execId) => armed.push([botId, execId]),
      onConfirmArchiveDelegation: (botId, execId) => confirmed.push([botId, execId]),
      onCancelArchiveDelegation: () => {
        cancels += 1;
      },
    });
    const tree = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "bot", botId: "pm" },
        inspTab: "tasks",
        confirmingArchiveExecId: PR19_NAMED_ID,
      }),
      env,
    );
    const card = findByData(tree, "data-task", PR19_NAMED_ID);
    assert.ok(card);
    const confirmBox = findByData(card, "data-archive-confirm");
    assert.ok(confirmBox, "inline confirmation armed on the card");
    assert.equal(confirmBox.props["role"], "alert");
    assert.ok(textOf(confirmBox).includes("归档这个子 Agent？"));
    click(findByData(card, "data-act-archive-worker-confirm", PR19_NAMED_ID));
    assert.deepEqual(confirmed, [["pm", PR19_NAMED_ID]]);
    click(findByData(card, "data-act-archive-worker-cancel", PR19_NAMED_ID));
    assert.equal(cancels, 1);
    click(findByData(card, "data-act-archive-worker", PR19_NAMED_ID));
    assert.deepEqual(armed, [["pm", PR19_NAMED_ID]]);

    const enTree = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "bot", botId: "pm" },
        inspTab: "tasks",
        confirmingArchiveExecId: PR19_NAMED_ID,
        locale: "en",
      }),
      baseEnv({ locale: "en" }),
    );
    const enCard = findByData(enTree, "data-task", PR19_NAMED_ID);
    assert.ok(enCard);
    const enConfirm = findByData(enCard, "data-archive-confirm");
    assert.ok(enConfirm);
    assert.ok(textOf(enConfirm).includes("Archive this sub-agent?"));
    assert.ok(textOf(findByData(enCard, "data-act-archive-worker-confirm", PR19_NAMED_ID) as Descriptor).includes("Archive"));
  });

  it("sidebar search matches name (and execId) but ignores archived rows", () => {
    const byName = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "bot", botId: "pm" },
        expandedBots: ["pm"],
        search: "月度",
      }),
      baseEnv(),
    );
    assert.ok(findByData(byName, "data-worker-row", PR19_NAMED_ID), "name search surfaces the named row");

    const byArchivedName = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(pr19Executions()),
        selection: { kind: "bot", botId: "pm" },
        expandedBots: ["pm"],
        search: "旧子",
      }),
      baseEnv(),
    );
    assert.equal(findByData(byArchivedName, "data-worker-row", PR19_ARCHIVED_ID), null, "archived rows ignored by search");
    assert.equal(findByData(byArchivedName, "data-worker-row"), null, "no worker rows match an archived-only name");
  });

  it("wrapper: archived-section expansion survives a refresh tick; archive confirm calls the UI bridge + notice", async () => {
    const hooks = new FakeHooks();
    const archiveCalls: Array<Record<string, unknown>> = [];
    const plain: Plain = {
      workbenchSnapshot: async () => pr19Snapshot(pr19Executions()),
      readLayeredConventions: async () => ({ botId: "pm", workspaceId: "ws-a", global: "", workspace: "", bot: "" }),
      cognitionPanel: async () => COGNITION,
      botHeader: async () => HEADER,
      archiveDelegation: async (args) => {
        archiveCalls.push(args);
        return { execId: args["execId"] };
      },
    };
    const deps = fakeDeps(hooks, plain, { locale: "zh", useRegistry: () => [] });
    const render = (): unknown => {
      hooks.beginRender();
      return WorkbenchAppWrapper({}, deps);
    };
    render();
    hooks.runEffects();
    await flush();
    let tree = render();
    const toggle = findByData(tree, "data-archived-tasks-toggle");
    assert.ok(toggle, "archived toggle rendered by wrapper");
    assert.equal(toggle.props["aria-expanded"], false, "collapsed by default");
    click(toggle);
    tree = render();
    assert.equal(findByData(tree, "data-archived-tasks-toggle")?.props["aria-expanded"], true, "expanded after tap");
    assert.ok(findByData(tree, "data-task", PR19_ARCHIVED_ID), "archived card visible");

    notifyWorkbenchRefresh();
    hooks.runEffects();
    await flush();
    tree = render();
    assert.equal(
      findByData(tree, "data-archived-tasks-toggle")?.props["aria-expanded"],
      true,
      "expanded state survives the live-refresh tick",
    );

    // Archive flow: arm on the named card, confirm, bridge called, notice shown.
    click(findByData(tree, "data-act-archive-worker", PR19_NAMED_ID));
    tree = render();
    assert.ok(findByData(tree, "data-act-archive-worker-confirm", PR19_NAMED_ID), "confirmation armed");
    click(findByData(tree, "data-act-archive-worker-confirm", PR19_NAMED_ID));
    await flush();
    assert.deepEqual(archiveCalls, [{ botId: "pm", execId: PR19_NAMED_ID }]);
    tree = render();
    assert.ok(textOf(tree).includes("已归档子 Agent"), "zh archived notice shown");
  });

  it("archived card without endedAt falls back to createdAt (never archivedAt)", () => {
    const executions = pr19Executions()
      .filter((e) => e.archivedAt != null)
      .map((e) => ({ ...e, endedAt: null }));
    const tree = WorkbenchApp(
      baseProps({
        snapshot: pr19Snapshot(executions),
        selection: { kind: "bot", botId: "pm" },
        inspTab: "tasks",
        archivedTasksExpanded: true,
      }),
      baseEnv(),
    );
    const archivedCard = findByData(tree, "data-task", PR19_ARCHIVED_ID);
    assert.ok(archivedCard, "archived card rendered");
    const text = textOf(archivedCard);
    assert.ok(text.includes(workbenchTimeLabel(1_700_000_000_000)), "falls back to createdAt label");
    assert.ok(
      !text.includes(workbenchTimeLabel(1_700_000_300_000)),
      "archivedAt label never rendered",
    );
  });

  it("wrapper: switching to a Workspace Agent session clears the armed sub-agent archive confirmation", async () => {
    const hooks = new FakeHooks();
    let agentPresent = true;
    const withAgent = (): WorkbenchSnapshot => {
      const snapshot = pr19Snapshot(pr19Executions());
      snapshot.workspaces[0]!.agentSessions = [
        {
          sessionRecordId: "as-1",
          workspaceId: "ws-a",
          sessionId: "sess-as1",
          title: "Agent One",
          status: "active",
          createdAt: 1_700_000_100_000,
          handedOffToBotId: null,
        },
      ];
      return snapshot;
    };
    const plain: Plain = {
      workbenchSnapshot: async () => (agentPresent ? withAgent() : pr19Snapshot(pr19Executions())),
      readLayeredConventions: async () => ({ botId: "pm", workspaceId: "ws-a", global: "", workspace: "", bot: "" }),
      cognitionPanel: async () => COGNITION,
      botHeader: async () => HEADER,
    };
    const deps = fakeDeps(hooks, plain, { locale: "zh", useRegistry: () => [] });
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
    // Arm the sub-agent archive confirmation on the named task card.
    click(findByData(tree, "data-act-archive-worker", PR19_NAMED_ID));
    tree = render();
    assert.ok(
      findByData(tree, "data-act-archive-worker-confirm", PR19_NAMED_ID),
      "confirmation armed on the Bot task card",
    );

    // Switch to the Workspace Agent session: selectAgentByRecord must
    // clear the armed confirmation.
    click(findByData(tree, "data-agent-session-row", "as-1"));
    tree = render();
    await settle();
    tree = render();
    assert.equal(
      findByData(tree, "data-act-archive-worker-confirm"),
      null,
      "no confirmation shown while the Agent session is selected",
    );

    // The Agent session disappears from the snapshot, so effective
    // selection falls back to the Bot WITHOUT any select handler
    // running — the formerly armed confirmation must stay cleared.
    agentPresent = false;
    notifyWorkbenchRefresh();
    await settle();
    tree = render();
    assert.ok(findByData(tree, "data-task", PR19_NAMED_ID), "Bot task card visible again after fallback");
    assert.equal(
      findByData(tree, "data-act-archive-worker-confirm"),
      null,
      "stale archive confirmation was cleared by selectAgentByRecord",
    );
  });
});
