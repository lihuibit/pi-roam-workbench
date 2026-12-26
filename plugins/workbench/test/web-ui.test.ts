// PR-6 web UI: additive registration (CodingRailSections body,
// SessionParts header, command palette) with explicit coexistence
// (the rail view token is never contributed), the pure view-models
// (grouping, header, line diff), and the presentational components
// (sidebar group, Bot header with the rollover button, conventions
// editor, cognition panel). `web.tsx` itself is not imported here:
// Node cannot load `.tsx`, so the facet's wiring is covered by the
// plugin-shell text assertions plus `pi-roam plugin check`, while
// everything it registers is exercised for real below.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BotHeaderView, CognitionPanelView, WorkbenchSnapshot } from "../contract.ts";
import { messages } from "../messages.ts";
import { workbenchPlugin } from "../plugin.ts";
import {
  BotSessionHeader,
  ConventionsPanel,
  CognitionPanel,
  CreateWorkspaceBotModal,
  WORKBENCH_COMMANDS,
  WorkbenchRailSection,
  botHeaderModel,
  createWorkspaceBotInputFromValues,
  diffLines,
  groupWorkbenchSnapshot,
  initialCreateWorkspaceBotFormState,
  nextCreateWorkspaceBotFormState,
  registerWorkbenchWeb,
  slugifyWorkbenchId,
  validateCreateWorkspaceBotForm,
  workbenchCommandHandlers,
  workbenchCommandObjects,
  type UiEnv,
} from "../ui.ts";
import {
  CodingRailSectionsToken,
  FallbackCodingRailSections,
  FallbackSessionParts,
  FallbackTranslations,
  SessionPartsToken,
  TranslationsToken,
  descriptorElementFactory,
  fallbackTranslations,
  realTranslations,
  webMessageTitle,
  webPeerLoaded,
  workbenchCatalog,
  workbenchTranslations,
  type ElementFactory,
} from "../web-host.ts";
import { notifyWorkbenchRefresh, subscribeWorkbenchRefresh } from "../web-wrappers.ts";
import { FakeFacetSelf } from "./helpers.ts";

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

function walk(node: unknown, out: Descriptor[] = []): Descriptor[] {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
  } else if (isDescriptor(node)) {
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

function env(overrides: Partial<UiEnv> = {}): UiEnv {
  // These presentational suites assert the Chinese catalog verbatim;
  // the locale is explicit here (production detects the browser's).
  return { h: descriptorElementFactory satisfies ElementFactory, locale: "zh", ...overrides };
}

function registrationDeps(overrides: Partial<Parameters<typeof registerWorkbenchWeb>[1]> = {}) {
  const railToken = { kind: "registry", name: "pi.coding.rail-sections", version: 1 };
  const partsToken = { kind: "registry", name: "pi.transcript.session-parts", version: 1 };
  const commandsToken = { kind: "registry", name: "pi.command-declarations", version: 1 };
  const holdToken = { kind: "registry", name: workbenchPlugin.id("page-hold"), version: 1 };
  const railComponent = () => null;
  const headerComponent = () => null;
  const holdComponent = () => null;
  return {
    railToken,
    partsToken,
    commandsToken,
    holdToken,
    railComponent,
    headerComponent,
    holdComponent,
    deps: {
      CodingRailSections: railToken,
      SessionParts: partsToken,
      commandFn: (self: { contribute(t: unknown, v: unknown): void }, cmd: unknown) =>
        self.contribute(commandsToken, [cmd]),
      pageHoldFn: (self: { contribute(t: unknown, v: unknown): void }, component: unknown) =>
        self.contribute(holdToken, [component]),
      titleFor: (key: keyof typeof messages.en) => messages.zh[key],
      railSectionComponent: railComponent,
      botHeaderComponent: headerComponent,
      commandHoldComponent: holdComponent,
      ...overrides,
    },
  };
}

describe("web registration (additive only, never the rail view)", () => {
  it("contributes CodingRailSections body + SessionParts header + 3 commands + page hold", () => {
    const { railToken, partsToken, commandsToken, holdToken, railComponent, headerComponent, holdComponent, deps } =
      registrationDeps();
    const self = new FakeFacetSelf();
    const registration = registerWorkbenchWeb(self, deps);

    assert.equal(registration.railSectionPart, "lihui.workbench.rail-section");
    assert.equal(registration.botHeaderPart, "lihui.workbench.bot-header");
    assert.deepEqual(registration.commandIds, [
      "lihui.workbench.new-workspace-bot",
      "lihui.workbench.edit-conventions",
      "lihui.workbench.rollover",
    ]);

    const rail = self.contributions.find((entry) => entry.registry === railToken);
    assert.ok(rail, "CodingRailSections contribution present");
    const railEntries = rail.value as Array<Record<string, unknown>>;
    assert.equal(railEntries.length, 1);
    assert.equal(railEntries[0]?.["slot"], "body");
    assert.equal(railEntries[0]?.["part"], "lihui.workbench.rail-section");
    assert.equal(railEntries[0]?.["title"], "工作台");
    assert.equal(typeof railEntries[0]?.["order"], "number");
    assert.equal(railEntries[0]?.["component"], railComponent);

    const parts = self.contributions.find((entry) => entry.registry === partsToken);
    assert.ok(parts, "SessionParts contribution present");
    const partEntries = parts.value as Array<Record<string, unknown>>;
    assert.equal(partEntries.length, 1);
    assert.equal(partEntries[0]?.["slot"], "header");
    assert.equal(partEntries[0]?.["part"], "lihui.workbench.bot-header");
    assert.equal(partEntries[0]?.["component"], headerComponent);

    const commands = self.contributions
      .filter((entry) => entry.registry === commandsToken)
      .flatMap((entry) => entry.value as Array<{ id: string; title: unknown }>);
    assert.deepEqual(
      commands.map((cmd) => cmd.id),
      [
        "lihui.workbench.new-workspace-bot",
        "lihui.workbench.edit-conventions",
        "lihui.workbench.rollover",
      ],
    );
    assert.deepEqual(
      commands.map((cmd) => cmd.title),
      ["新建工作区 / 新建 Bot", "编辑约定", "换新段"],
    );

    const hold = self.contributions.find((entry) => entry.registry === holdToken);
    assert.ok(hold, "page-hold contribution present");
    assert.deepEqual((hold.value as unknown[])[0], holdComponent);
  });

  it("contributes the message catalog to Translations so titles never show raw keys", () => {
    const translationsToken = { kind: "registry", name: "chord.translations", version: 1 };
    const payload = [
      { namespace: "lihui.workbench", locale: "en", messages: messages.en },
      { namespace: "lihui.workbench", locale: "zh", messages: messages.zh },
    ];
    const { deps } = registrationDeps({ Translations: translationsToken, translations: payload });
    const self = new FakeFacetSelf();
    const registration = registerWorkbenchWeb(self, deps);
    assert.equal(registration.translationsContributed, true);
    const contribution = self.contributions.find((entry) => entry.registry === translationsToken);
    assert.ok(contribution, "Translations contribution present");
    assert.equal(contribution.value, payload, "the catalog payload itself is contributed");

    // Without the deps there is no Translations contribution (headless
    // helpers that do not wire the peer catalog keep the old shape).
    const bare = registrationDeps();
    const bareSelf = new FakeFacetSelf();
    assert.equal(registerWorkbenchWeb(bareSelf, bare.deps).translationsContributed, false);
    assert.equal(bareSelf.contributions.some((entry) => entry.registry === translationsToken), false);
  });

  it("rail entry carries both Pi Roam 1.10 (id/Section) and 1.11 (part/component) spellings", () => {
    const { railToken, deps } = registrationDeps();
    const self = new FakeFacetSelf();
    registerWorkbenchWeb(self, deps);
    const rail = self.contributions.find((entry) => entry.registry === railToken);
    const entry = (rail?.value as Array<Record<string, unknown>>)[0];
    assert.ok(entry);
    assert.equal(entry["part"], "lihui.workbench.rail-section");
    assert.equal(entry["id"], "lihui.workbench.rail-section");
    assert.equal(entry["component"], entry["Section"]);
    assert.ok(entry["component"], "one component serves both section shapes");
  });

  it("never contributes, replaces, or wraps the rail view token (coexistence)", async () => {
    const { deps } = registrationDeps();
    const self = new FakeFacetSelf();
    registerWorkbenchWeb(self, deps);

    // No contribution lands on any token whose name mentions the rail view,
    // and no entry asks to replace another plugin's component.
    for (const { registry, value } of self.contributions) {
      const name = (registry as { name?: unknown })?.name;
      assert.ok(
        !(typeof name === "string" && name.includes("rail-view")),
        `contribution must not target the rail view token (got ${String(name)})`,
      );
      assert.ok(!JSON.stringify(value).includes("replaces"), "no replaces entries anywhere");
    }

    // With the real peer installed, the contributed components must not be
    // the peer's rail view implementation token either.
    if (webPeerLoaded) {
      const specifier = "@earendil-works/pi-roam/v1/web/coding";
      const coding = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
      const railView = coding["RailView"];
      for (const { value } of self.contributions) {
        for (const entry of value as Array<Record<string, unknown>>) {
          assert.notEqual(entry["component"], railView);
        }
      }
    }
  });

  it("command definitions carry the required Chinese palette titles", () => {
    assert.deepEqual(
      WORKBENCH_COMMANDS.map((def) => [def.id, def.fallbackTitle]),
      [
        ["lihui.workbench.new-workspace-bot", "新建工作区 / 新建 Bot"],
        ["lihui.workbench.edit-conventions", "编辑约定"],
        ["lihui.workbench.rollover", "换新段"],
      ],
    );
    const objects = workbenchCommandObjects((key) => messages.zh[key]) as Array<Record<string, unknown>>;
    assert.deepEqual(objects.map((obj) => obj["title"]), ["新建工作区 / 新建 Bot", "编辑约定", "换新段"]);
  });

  it("command handlers fire their env callbacks (rollover is session-scoped)", () => {
    const calls: string[] = [];
    const handlers = workbenchCommandHandlers(
      env({
        onCommandNewWorkspaceBot: () => calls.push("new"),
        onCommandEditConventions: () => calls.push("edit"),
        onCommandRollover: (sessionId) => calls.push(`rollover:${sessionId}`),
      }),
    );
    handlers.newWorkspaceBot();
    handlers.editConventions();
    handlers.rollover("sess-1");
    assert.deepEqual(calls, ["new", "edit", "rollover:sess-1"]);
  });
});

function snapshotFixture(): WorkbenchSnapshot {
  return {
    workspaces: [
      {
        workspace: {
          workspaceId: "ws-b",
          name: "Beta",
          dir: "/tmp/beta",
          defaultDevModel: null,
          defaultReviewModel: null,
          agentsMdPath: null,
        },
        agentSessions: [], bots: [
          {
            bot: {
              botId: "zeta",
              name: "Zeta",
              role: "",
              workspaceId: "ws-b",
              mainModel: null,
              reflectModel: null,
              sessionId: null,
            },
            session: null,
            executions: [],
          },
        ],
      },
      {
        workspace: {
          workspaceId: "ws-a",
          name: "Alpha",
          dir: "/tmp/alpha",
          defaultDevModel: null,
          defaultReviewModel: null,
          agentsMdPath: "/tmp/alpha/AGENTS.md",
        },
        agentSessions: [], bots: [
          {
            bot: {
              botId: "planner",
              name: "Planner",
              role: "planning",
              workspaceId: "ws-a",
              mainModel: "m1",
              reflectModel: null,
              sessionId: "sess-planner",
            },
            session: {
              bot_id: "planner",
              session_id: "sess-planner",
              part: 2,
              epoch: 3,
              state: "normal",
              compactions: 0,
              base_tokens: 0,
              pending_rollover: null,
              pending_compaction: null,
              updated_at: 1,
            } as never,
            executions: [
              { execId: "exec-1", execSession: "sess-exec-1", role: "dev", status: "running", delivered: false, createdAt: 10, name: null, model: null, archivedAt: null },
              { execId: "exec-3", execSession: "sess-exec-3", role: "research", status: "done", delivered: true, createdAt: 1, name: "已归档子 Agent", model: null, archivedAt: 9999 },
              { execId: "exec-2", execSession: "sess-exec-2", role: "review", status: "done", delivered: true, createdAt: 5, name: "复核专家", model: "acme/rev", archivedAt: null },
            ],
          },
        ],
      },
    ],
  };
}

describe("sidebar grouping", () => {
  it("groups by workspace (sorted), shows Bots, live execution statuses, click-to-open", () => {
    const groups = groupWorkbenchSnapshot(snapshotFixture());
    assert.deepEqual(groups.map((group) => group.workspace.workspaceId), ["ws-a", "ws-b"]);

    const opened: string[] = [];
    const tree = WorkbenchRailSection({ snapshot: snapshotFixture() }, env({ onOpenSession: (id) => opened.push(id) }));
    const text = textOf(tree);
    assert.match(text, /Alpha/);
    assert.match(text, /Beta/);
    assert.match(text, /Planner/);
    assert.match(text, /dev · running/);
    assert.match(text, /review · done/);

    const openButtons = findByProp(tree, "data-open-session").filter((entry) => entry.props["data-open-session"] === "sess-planner");
    assert.equal(openButtons.length, 1);
    (openButtons[0]?.props["onClick"] as () => void)();
    assert.deepEqual(opened, ["sess-planner"], "click navigates to the Bot session");

    const execs = findByProp(tree, "data-exec-status");
    assert.deepEqual(execs.map((entry) => entry.props["data-exec-status"]), ["running", "done"]);
    assert.ok(textOf(tree).includes("Zeta"), "session-less Bot still listed");
  });

  it("PR #19: legacy rail shows <display name> · <role> · <status>, hides archived, title carries execId", () => {
    const tree = WorkbenchRailSection({ snapshot: snapshotFixture() }, env());
    const text = textOf(tree);
    assert.match(text, /复核专家 · review · done/);
    assert.match(text, /exec-1 · dev · running/);
    assert.doesNotMatch(text, /已归档子 Agent/, "archived executions hidden in the legacy rail");
    const byExec = new Map(
      findByProp(tree, "data-workbench-exec").map((entry) => [entry.props["data-workbench-exec"], entry]),
    );
    assert.equal(byExec.get("exec-2")?.props["title"], "复核专家 · exec-2");
    assert.equal(byExec.get("exec-1")?.props["title"], "exec-1");
    assert.equal(byExec.has("exec-3"), false, "archived exec not rendered");
  });

  it("renders nothing without a snapshot", () => {
    assert.equal(WorkbenchRailSection({ snapshot: null }, env()), null);
    assert.equal(WorkbenchRailSection({}, env()), null);
  });
});

function headerFixture(overrides: Partial<BotHeaderView> = {}): BotHeaderView {
  return {
    botId: "planner",
    workspaceId: "ws-a",
    sessionId: "sess-planner",
    part: 2,
    epoch: 3,
    contextTokens: 4000,
    usableTokens: 8000,
    percent: 50,
    pendingRollover: false,
    ...overrides,
  };
}

describe("Bot session header", () => {
  it("renders only on Bot sessions: null header renders null, Bot header shows part/epoch/usage + 换新段", () => {
    assert.equal(BotSessionHeader({ session: "sess-other" }, env()), null);
    assert.equal(BotSessionHeader({ session: "sess-other", header: null }, env()), null);
    assert.equal(botHeaderModel(null).visible, false);
    assert.equal(botHeaderModel(undefined).visible, false);

    const rolled: string[] = [];
    const tree = BotSessionHeader(
      { session: "sess-planner", header: headerFixture() },
      env({ onRollover: (id) => rolled.push(id) }),
    );
    const text = textOf(tree);
    assert.match(text, /段 2/);
    assert.match(text, /epoch 3/);
    assert.match(text, /50% · 4K \/ 8K/);
    const button = findByProp(tree, "data-bot-rollover-button");
    assert.equal(button.length, 1);
    assert.match(textOf(button[0]), /换新段/);
    (button[0]?.props["onClick"] as () => void)();
    assert.deepEqual(rolled, ["sess-planner"], "button requests rollover for this Bot session");
  });

  it("unknown usage and a queued rollover are shown honestly", () => {
    const model = botHeaderModel(headerFixture({ contextTokens: null, usableTokens: null, percent: null, pendingRollover: true }), "zh");
    assert.equal(model.visible, true);
    assert.match(model.usageLabel, /上下文未知|context unknown/);
    const tree = BotSessionHeader(
      { session: "sess-planner", header: headerFixture({ contextTokens: null, usableTokens: null, percent: null, pendingRollover: true }) },
      env(),
    );
    assert.equal(findByProp(tree, "data-bot-header-pending").length, 1);
  });
});

describe("conventions panel (presentational)", () => {
  it("shows the saved text, edits a draft, and saves through the env callback", () => {
    const saved: Array<[string, string]> = [];
    const drafts: Array<[string, string]> = [];
    const tree = ConventionsPanel(
      { botId: "planner", content: "- 旧约定\n" },
      env({
        onSaveConventions: (botId, content) => void saved.push([botId, content]),
        onConventionsDraft: (botId, content) => void drafts.push([botId, content]),
      }),
    );
    const editor = findByProp(tree, "data-conventions-editor");
    assert.equal(editor.length, 1);
    assert.equal(editor[0]?.props["value"], "- 旧约定\n");
    (editor[0]?.props["onChange"] as (e: unknown) => void)({ target: { value: "- 新约定\n" } });
    assert.deepEqual(drafts, [["planner", "- 新约定\n"]]);

    const withDraft = ConventionsPanel(
      { botId: "planner", content: "- 旧约定\n", draft: "- 新约定\n" },
      env({ onSaveConventions: (botId, content) => void saved.push([botId, content]) }),
    );
    assert.equal(findByProp(withDraft, "data-conventions-editor")[0]?.props["value"], "- 新约定\n");
    const save = findByProp(withDraft, "data-conventions-save");
    assert.equal(save.length, 1);
    (save[0]?.props["onClick"] as () => void)();
    assert.deepEqual(saved, [["planner", "- 新约定\n"]]);
  });

  it("PR #11: layered mode shows three layers + profile editor and routes saves by layer", () => {
    const layerSaves: Array<[string, string, string]> = [];
    const layerPicks: string[] = [];
    const profileSaves: Array<[string, { name?: string; profile?: string }]> = [];
    const layered = {
      botId: "planner",
      workspaceId: "ws-a",
      global: "- 全局 G\n",
      workspace: "- 工作区 W\n",
      bot: "- 本 Bot B\n",
    };
    const tree = ConventionsPanel(
      {
        botId: "planner",
        content: layered.bot,
        layered,
        layer: "workspace",
        botName: "Planner",
        profile: "负责派活",
      },
      env({
        onSaveLayerConventions: (botId, layer, content) => void layerSaves.push([botId, layer, content]),
        onConventionLayer: (botId, layer) => void layerPicks.push(`${botId}:${layer}`),
        onSaveBotProfile: (botId, input) => void profileSaves.push([botId, input]),
      }),
    );
    const layerButtons = findByProp(tree, "data-conv-layer-panel");
    assert.deepEqual(
      layerButtons.map((button) => button.props["data-conv-layer-panel"]),
      ["global", "workspace", "bot"],
    );
    ((layerButtons[0]?.props["onClick"] as () => void) ?? (() => assert.fail("global pill clickable")))();
    assert.deepEqual(layerPicks, ["planner:global"]);
    // Editor shows the selected (workspace) layer's saved text.
    assert.equal(findByProp(tree, "data-conventions-editor")[0]?.props["value"], "- 工作区 W\n");
    (findByProp(tree, "data-conventions-save")[0]?.props["onClick"] as () => void)();
    assert.deepEqual(layerSaves, [["planner", "workspace", "- 工作区 W\n"]]);
    // Profile editor seeded from botName/profile; save sends name+profile only.
    assert.equal(findByProp(tree, "data-profile-name")[0]?.props["value"], "Planner");
    assert.equal(findByProp(tree, "data-profile-editor")[0]?.props["value"], "负责派活");
    (findByProp(tree, "data-profile-save")[0]?.props["onClick"] as () => void)();
    assert.deepEqual(profileSaves, [["planner", { name: "Planner", profile: "负责派活" }]]);
  });

  it("PR #11: create form profile maps to the Bot role in the bridge input", () => {
    const values = {
      ...initialCreateWorkspaceBotFormState().values,
      workspaceId: "ws-a",
      workspaceName: "Alpha",
      workspaceDir: "/tmp/a",
      botId: "planner",
      botName: "Planner",
      botProfile: "负责拆解与派活",
    };
    const input = createWorkspaceBotInputFromValues(values);
    assert.equal(input.bot.role, "负责拆解与派活");
    const noProfile = createWorkspaceBotInputFromValues({ ...values, botProfile: "  " });
    assert.equal(noProfile.bot.role, undefined);
  });
});

describe("cognition panel (presentational) and line diff", () => {
  it("diffLines: same/add/delete in order, identical texts all-same, empty sides", () => {
    assert.deepEqual(diffLines("a\nb\nc", "a\nx\nc\nd"), [
      { kind: "same", text: "a" },
      { kind: "delete", text: "b" },
      { kind: "add", text: "x" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
    assert.deepEqual(diffLines("same", "same"), [{ kind: "same", text: "same" }]);
    assert.deepEqual(diffLines("", "new"), [
      { kind: "delete", text: "" },
      { kind: "add", text: "new" },
    ]);
  });

  it("shows current, last-5 history with rollback, selected diff, and pending checks", () => {
    const panel: CognitionPanelView = {
      botId: "planner",
      current: "# 认知 v3\n- 新条目\n",
      history: [
        { name: "2026-01-03-v3.md", content: "# 认知 v3\n- 新条目\n" },
        { name: "2026-01-02-v2.md", content: "# 认知 v2\n- 旧条目\n" },
      ],
      pendingChecks: [
        {
          id: "pc_1",
          scope: "bot",
          conventionEventId: 9,
          conventionExcerpt: "BR-fix 前先看方案",
          suspicion: "最近两次都直接放行，可能只针对小修复",
          evidenceEventIds: [41, 42],
          status: "open",
          createdAt: "2026-01-03T00:00:00.000Z",
        },
      ],
    };
    const rolled: Array<[string, string]> = [];
    const selected: Array<[string, string]> = [];
    const tree = CognitionPanel(
      { panel, selectedHistoryName: "2026-01-02-v2.md" },
      env({
        onRollbackCognition: (botId, name) => void rolled.push([botId, name]),
        onSelectHistory: (botId, name) => void selected.push([botId, name]),
      }),
    );
    const text = textOf(tree);
    assert.match(text, /新条目/);
    assert.match(text, /BR-fix 前先看方案/);
    assert.match(text, /待确认/, "pending status is localized, never the raw enum");

    const diffs = findByProp(tree, "data-cognition-diff");
    assert.equal(diffs.length, 1);
    const diffText = textOf(diffs[0]);
    assert.match(diffText, /-\s+# 认知 v2/);
    assert.match(diffText, /\+\s+# 认知 v3/);
    assert.match(diffText, /-\s+旧条目/);
    assert.match(diffText, /\+\s+-\s+新条目/);

    const rollback = findByProp(tree, "data-cognition-rollback").filter(
      (entry) => entry.props["data-cognition-rollback"] === "2026-01-02-v2.md",
    );
    assert.equal(rollback.length, 1);
    (rollback[0]?.props["onClick"] as () => void)();
    assert.deepEqual(rolled, [["planner", "2026-01-02-v2.md"]]);

    const select = findByProp(tree, "data-cognition-select-history");
    assert.equal(select.length, 2);
    (select[1]?.props["onClick"] as () => void)();
    assert.deepEqual(selected, [["planner", "2026-01-02-v2.md"]]);

    const empty = CognitionPanel(
      { panel: { botId: "planner", current: "", history: [], pendingChecks: [] } },
      env(),
    );
    assert.match(textOf(empty), /暂无历史版本/);
    assert.equal(CognitionPanel({ panel: null }, env()), null);
  });
});

describe("creation form model: slug, auto-ID, validation, bridge input", () => {
  it("slugifies display names to safe registry ids", () => {
    assert.equal(slugifyWorkbenchId("My Project"), "my-project");
    assert.equal(slugifyWorkbenchId("Planner Bot!"), "planner-bot");
    assert.equal(slugifyWorkbenchId("  Alpha__Beta  "), "alpha-beta");
    assert.equal(slugifyWorkbenchId("a/b c"), "a-b-c");
    assert.equal(slugifyWorkbenchId("工作区"), "");
    assert.equal(slugifyWorkbenchId(""), "");
    assert.ok(slugifyWorkbenchId("x".repeat(100)).length <= 64);
  });

  it("auto-slugs IDs from names until the user edits the ID by hand", () => {
    let state = initialCreateWorkspaceBotFormState();
    state = nextCreateWorkspaceBotFormState(state, "workspaceName", "My Project");
    assert.equal(state.values.workspaceId, "my-project");
    state = nextCreateWorkspaceBotFormState(state, "workspaceName", "Other Project");
    assert.equal(state.values.workspaceId, "other-project", "ID keeps following the name");
    state = nextCreateWorkspaceBotFormState(state, "workspaceId", "custom-ws");
    state = nextCreateWorkspaceBotFormState(state, "workspaceName", "Renamed Project");
    assert.equal(state.values.workspaceId, "custom-ws", "hand-edited ID is never overwritten");

    state = nextCreateWorkspaceBotFormState(state, "botName", "Planner Bot");
    assert.equal(state.values.botId, "planner-bot");
    state = nextCreateWorkspaceBotFormState(state, "botId", "my-bot");
    state = nextCreateWorkspaceBotFormState(state, "botName", "Other Bot");
    assert.equal(state.values.botId, "my-bot");
    assert.equal(state.values.workspaceId, "custom-ws", "Bot edits never touch the workspace ID");
  });

  it("validates like the store (required, absolute dir, safe slugs) in Chinese", () => {
    const valid = {
      workspaceId: "my-project",
      workspaceName: "My Project",
      workspaceDir: "/tmp/my-project",
      botId: "planner-bot",
      botName: "Planner Bot",
      model: "",
    };
    assert.equal(validateCreateWorkspaceBotForm(valid, "zh"), null);
    assert.equal(validateCreateWorkspaceBotForm({ ...valid, workspaceName: " " }, "zh"), "请填写工作区名称");
    assert.equal(validateCreateWorkspaceBotForm({ ...valid, workspaceDir: "" }, "zh"), "请填写工作区目录");
    assert.match(validateCreateWorkspaceBotForm({ ...valid, workspaceDir: "relative/path" }, "zh") ?? "", /绝对路径/);
    assert.equal(validateCreateWorkspaceBotForm({ ...valid, workspaceId: "" }, "zh"), "请填写工作区 ID");
    assert.match(validateCreateWorkspaceBotForm({ ...valid, workspaceId: "Bad ID" }, "zh") ?? "", /工作区 ID/);
    assert.equal(validateCreateWorkspaceBotForm({ ...valid, botName: "" }, "zh"), "请填写 Bot 名称");
    assert.equal(validateCreateWorkspaceBotForm({ ...valid, botId: " " }, "zh"), "请填写 Bot ID");
    assert.match(validateCreateWorkspaceBotForm({ ...valid, botId: "-bad" }, "zh") ?? "", /Bot ID/);
    assert.equal(validateCreateWorkspaceBotForm({ ...valid, workspaceDir: "~/proj" }, "zh"), null);
  });

  it("builds the bridge input (trimmed, empty model omitted, model kept)", () => {
    const input = createWorkspaceBotInputFromValues({
      workspaceId: " ws-a ",
      workspaceName: " Alpha ",
      workspaceDir: " /tmp/alpha ",
      botId: " planner ",
      botName: " Planner ",
      model: " ",
    });
    assert.deepEqual(input, {
      workspace: { workspaceId: "ws-a", name: "Alpha", dir: "/tmp/alpha" },
      bot: { botId: "planner", name: "Planner", workspaceId: "ws-a" },
    });
    const withModel = createWorkspaceBotInputFromValues({
      workspaceId: "ws-a",
      workspaceName: "Alpha",
      workspaceDir: "/tmp/alpha",
      botId: "planner",
      botName: "Planner",
      model: "gpt-x",
    });
    assert.equal(withModel.bot.mainModel, "gpt-x");
  });
});

describe("sidebar empty state and inline creation form (presentational)", () => {
  const emptySnapshot: WorkbenchSnapshot = { workspaces: [] };

  it("empty: Chinese guide + always-visible create button; click toggles the form", () => {
    let toggles = 0;
    const tree = WorkbenchRailSection(
      { snapshot: emptySnapshot },
      env({ onToggleCreateWorkspaceBot: () => toggles++ }),
    );
    const text = textOf(tree);
    assert.match(text, /还没有工作区，点击下方创建第一个 Bot/);
    const toggle = findByProp(tree, "data-workbench-create-toggle");
    assert.equal(toggle.length, 1);
    assert.equal(textOf(toggle[0]), "+ 新建工作区 / 新建 Bot");
    assert.equal(toggle[0]?.props["aria-expanded"], false);
    (toggle[0]?.props["onClick"] as () => void)();
    assert.equal(toggles, 1);
    assert.equal(findByProp(tree, "data-create-workspace-name").length, 0, "form closed by default");
  });

  it("open: form shows labeled Chinese fields; edits and submit flow through env values", () => {
    const values = {
      workspaceId: "my-project",
      workspaceName: "My Project",
      workspaceDir: "",
      botId: "planner-bot",
      botName: "Planner Bot",
      model: "",
    };
    const edits: Array<[string, string]> = [];
    const submits: unknown[] = [];
    const tree = WorkbenchRailSection(
      { snapshot: emptySnapshot, createOpen: true, createValues: values },
      env({
        onCreateWorkspaceBotField: (field, value) => void edits.push([field, value]),
        onSubmitCreateWorkspaceBot: (submitted) => void submits.push(submitted),
      }),
    );
    const text = textOf(tree);
    for (const label of ["工作区名称", "工作区目录", "工作区 ID", "Bot 名称", "Bot ID", "模型（可选）"]) {
      assert.ok(text.includes(label), `label ${label} shown`);
    }
    const nameInput = findByProp(tree, "data-create-workspace-name");
    assert.equal(nameInput.length, 1);
    assert.equal(nameInput[0]?.props["value"], "My Project");
    assert.equal(nameInput[0]?.props["placeholder"], "工作区名称");
    (nameInput[0]?.props["onChange"] as (e: unknown) => void)({ target: { value: "Renamed" } });
    assert.deepEqual(edits, [["workspaceName", "Renamed"]]);
    const dirInput = findByProp(tree, "data-create-workspace-dir");
    assert.match(String(dirInput[0]?.props["placeholder"]), /\/path\/to\/project/);
    const submit = findByProp(tree, "data-create-submit");
    assert.equal(submit.length, 1);
    (submit[0]?.props["onClick"] as () => void)();
    assert.deepEqual(submits, [values]);
  });

  it("non-empty: create button still rendered at the bottom of the section", () => {
    const tree = WorkbenchRailSection({ snapshot: snapshotFixture() }, env());
    assert.equal(findByProp(tree, "data-workbench-empty").length, 0, "no empty-state guide with workspaces");
    const toggle = findByProp(tree, "data-workbench-create-toggle");
    assert.equal(toggle.length, 1);
    assert.equal(textOf(toggle[0]), "+ 新建工作区 / 新建 Bot");
  });
});

describe("command-palette creation modal (presentational)", () => {
  it("renders a centered fixed overlay card with a × close button and the form", () => {
    let closes = 0;
    const tree = CreateWorkspaceBotModal(
      { values: initialCreateWorkspaceBotFormState().values },
      env({ onCloseCreateWorkspaceBot: () => closes++ }),
    );
    const overlay = findByProp(tree, "data-workbench-create-modal");
    assert.equal(overlay.length, 1);
    const style = overlay[0]?.props["style"] as Record<string, unknown>;
    assert.equal(style["position"], "fixed");
    assert.equal(style["inset"], 0);
    assert.equal(style["zIndex"], 1000);
    const card = findByProp(tree, "data-workbench-create-modal-card");
    assert.equal(card[0]?.props["role"], "dialog");
    assert.match(textOf(tree), /新建工作区 \/ 新建 Bot/);
    assert.equal(findByProp(tree, "data-create-workspace-name").length, 1, "shared form inside the card");
    const close = findByProp(tree, "data-create-close");
    assert.equal(close.length, 1);
    assert.equal(textOf(close[0]), "×");
    (close[0]?.props["onClick"] as () => void)();
    assert.equal(closes, 1);
    // Backdrop click (target === currentTarget) dismisses; card clicks do not.
    const onClick = overlay[0]?.props["onClick"] as (e: unknown) => void;
    const backdrop = {};
    onClick({ target: backdrop, currentTarget: backdrop });
    assert.equal(closes, 2);
    onClick({ target: {}, currentTarget: backdrop });
    assert.equal(closes, 2, "clicks inside the card never dismiss");
  });

  it("shows the inline validation/RPC error inside the card", () => {
    const tree = CreateWorkspaceBotModal(
      { values: initialCreateWorkspaceBotFormState().values, error: "请填写工作区名称" },
      env(),
    );
    const errors = findByProp(tree, "data-workbench-error");
    assert.equal(errors.length, 1);
    assert.equal(textOf(errors[0]), "请填写工作区名称");
  });
});

describe("memory panel collapse toggles (presentational)", () => {
  it("conventions: expanded by default, collapsed hides the editor, toggle fires env", () => {
    let toggles = 0;
    const open = ConventionsPanel(
      { botId: "planner", content: "- rule\n" },
      env({ onToggleConventionsPanel: () => toggles++ }),
    );
    assert.equal(findByProp(open, "data-conventions-editor").length, 1);
    const toggle = findByProp(open, "data-conventions-toggle");
    assert.equal(toggle[0]?.props["aria-expanded"], true);
    assert.match(textOf(toggle[0]), /收起/);
    assert.match(textOf(toggle[0]), /约定/);
    (toggle[0]?.props["onClick"] as () => void)();
    assert.equal(toggles, 1);
    const sectionStyle = (findByProp(open, "data-conventions-panel")[0]?.props["style"] ?? {}) as Record<string, unknown>;
    assert.ok(sectionStyle["borderRadius"], "panel styled");

    const closed = ConventionsPanel({ botId: "planner", content: "- rule\n", expanded: false }, env());
    assert.equal(findByProp(closed, "data-conventions-editor").length, 0);
    assert.match(textOf(findByProp(closed, "data-conventions-toggle")[0]), /展开/);
  });

  it("cognition: expanded by default, collapsed hides current/history, toggle fires env", () => {
    const panel: CognitionPanelView = {
      botId: "planner",
      current: "# v1\n",
      history: [{ name: "v0.md", content: "# v0\n" }],
      pendingChecks: [],
    };
    let toggles = 0;
    const open = CognitionPanel({ panel }, env({ onToggleCognitionPanel: () => toggles++ }));
    assert.equal(findByProp(open, "data-cognition-current").length, 1);
    const toggle = findByProp(open, "data-cognition-toggle");
    assert.equal(toggle[0]?.props["aria-expanded"], true);
    assert.match(textOf(toggle[0]), /收起/);
    (toggle[0]?.props["onClick"] as () => void)();
    assert.equal(toggles, 1);

    const closed = CognitionPanel({ panel, expanded: false }, env());
    assert.equal(findByProp(closed, "data-cognition-current").length, 0);
    assert.equal(findByProp(closed, "data-cognition-select-history").length, 0);
    assert.match(textOf(findByProp(closed, "data-cognition-toggle")[0]), /展开/);
  });
});

describe("Translations catalog payload (singleton, both modes)", () => {
  it("fallback token matches the real registry name+version", () => {
    assert.equal((FallbackTranslations as { name: string }).name, "chord.translations");
    assert.equal((FallbackTranslations as { version: number }).version, 1);
    if (webPeerLoaded) {
      assert.equal(TranslationsToken, realTranslations);
      assert.ok(workbenchCatalog !== null, "real maker catalog built once from the peer");
      assert.equal(workbenchTranslations, workbenchCatalog.translations, "contributed payload is the singleton catalog's");
      const title = webMessageTitle("workbenchSection") as { namespace?: unknown; key?: unknown };
      assert.equal(title.namespace, "lihui.workbench");
      assert.equal(title.key, "workbenchSection", "titles are MessageData, never raw strings, when the peer is present");
    } else {
      assert.equal(TranslationsToken, FallbackTranslations);
      assert.equal(workbenchCatalog, null);
      assert.equal(webMessageTitle("workbenchSection"), "工作台");
    }
  });

  it("payload carries en+zh under lihui.workbench (first entry declares)", () => {
    const payload = workbenchTranslations as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(payload) && payload.length >= 2);
    const locales = payload.map((entry) => entry["locale"]);
    assert.ok(locales.includes("en") && locales.includes("zh"), `locales: ${locales.join(",")}`);
    for (const entry of payload) assert.equal(entry["namespace"], "lihui.workbench");
    const en = payload.find((entry) => entry["locale"] === "en");
    const zh = payload.find((entry) => entry["locale"] === "zh");
    assert.equal((en?.["messages"] as Record<string, string>)["workbenchSection"], "Workbench");
    assert.equal((zh?.["messages"] as Record<string, string>)["workbenchSection"], "工作台");
    assert.equal((zh?.["messages"] as Record<string, string>)["newWorkspaceBot"], "新建工作区 / 新建 Bot");
    assert.equal((zh?.["messages"] as Record<string, string>)["editConventions"], "编辑约定");
    assert.equal((zh?.["messages"] as Record<string, string>)["rollover"], "换新段");
    assert.ok(en?.["declaration"], "first entry carries the declaration");
    // The headless fallback mirrors the same shape.
    assert.equal(fallbackTranslations[0]?.["namespace"], "lihui.workbench");
    const declaration = fallbackTranslations[0]?.["declaration"] as { own?: Map<string, unknown>; first?: unknown };
    assert.ok(declaration?.own instanceof Map);
    assert.equal(declaration.first, messages.en);
  });

  it("registerWorkbenchWeb contributes the singleton payload to TranslationsToken", () => {
    const { deps } = registrationDeps({ Translations: TranslationsToken, translations: workbenchTranslations });
    const self = new FakeFacetSelf();
    const registration = registerWorkbenchWeb(self, deps);
    assert.equal(registration.translationsContributed, true);
    const contribution = self.contributions.find((entry) => entry.registry === TranslationsToken);
    assert.ok(contribution, "recorded Translations contribution");
    assert.equal(contribution.value, workbenchTranslations);
  });
});

describe("web peer tokens (real chord 1.11.0 when installed)", () => {
  it("tokens carry the real registry names+version in both modes (fallback marked, peer real)", () => {
    assert.equal((FallbackCodingRailSections as { name: string }).name, "pi.coding.rail-sections");
    assert.equal((FallbackSessionParts as { name: string }).name, "pi.transcript.session-parts");
    if (!webPeerLoaded) {
      assert.equal(CodingRailSectionsToken, FallbackCodingRailSections);
      assert.equal(SessionPartsToken, FallbackSessionParts);
    }
  });

  it(
    "contributions land on the REAL CodingRailSections/SessionParts registries",
    { skip: !webPeerLoaded },
    async () => {
      const codingSpecifier = "@earendil-works/pi-roam/v1/web/coding";
      const transcriptSpecifier = "@earendil-works/pi-roam/v1/web/transcript";
      const coding = (await import(/* @vite-ignore */ codingSpecifier)) as Record<string, unknown>;
      const transcript = (await import(/* @vite-ignore */ transcriptSpecifier)) as Record<string, unknown>;
      assert.equal(CodingRailSectionsToken, coding["CodingRailSections"]);
      assert.equal(SessionPartsToken, transcript["SessionParts"]);
      assert.equal((CodingRailSectionsToken as { name: string }).name, "pi.coding.rail-sections");
      assert.equal((SessionPartsToken as { name: string }).name, "pi.transcript.session-parts");

      const self = new FakeFacetSelf();
      registerWorkbenchWeb(self, {
        Translations: TranslationsToken,
        translations: workbenchTranslations,
        CodingRailSections: CodingRailSectionsToken,
        SessionParts: SessionPartsToken,
        commandFn: (s, cmd) => s.contribute({ name: "pi.command-declarations" }, [cmd]),
        pageHoldFn: (s, component) => s.contribute({ name: "page-hold" }, [component]),
        titleFor: webMessageTitle,
        railSectionComponent: () => null,
        botHeaderComponent: () => null,
        commandHoldComponent: () => null,
      });
      const byRegistry = (token: unknown) => self.contributions.find((entry) => entry.registry === token);
      assert.ok(byRegistry(coding["CodingRailSections"]), "rail contribution on the real registry");
      assert.ok(byRegistry(transcript["SessionParts"]), "header contribution on the real registry");
      const translations = byRegistry(TranslationsToken);
      assert.ok(translations, "Translations contribution on the real registry");
      assert.equal(translations.value, workbenchTranslations);
      assert.equal((TranslationsToken as { name: string }).name, "chord.translations");
    },
  );
});

describe("workbench refresh signal (web-wrappers)", () => {
  it("notifies subscribers until unsubscribed (sibling wrappers share one signal)", () => {
    let heard = 0;
    const unsubscribe = subscribeWorkbenchRefresh(() => {
      heard += 1;
    });
    notifyWorkbenchRefresh();
    assert.equal(heard, 1);
    unsubscribe();
    notifyWorkbenchRefresh();
    assert.equal(heard, 1, "unsubscribed listener is no longer notified");
  });
});
