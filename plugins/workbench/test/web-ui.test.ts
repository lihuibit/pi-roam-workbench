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
  WORKBENCH_COMMANDS,
  WorkbenchRailSection,
  botHeaderModel,
  diffLines,
  groupWorkbenchSnapshot,
  registerWorkbenchWeb,
  workbenchCommandHandlers,
  workbenchCommandObjects,
  type UiEnv,
} from "../ui.ts";
import {
  CodingRailSectionsToken,
  FallbackCodingRailSections,
  FallbackSessionParts,
  SessionPartsToken,
  descriptorElementFactory,
  webPeerLoaded,
  type ElementFactory,
} from "../web-host.ts";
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
  return { h: descriptorElementFactory satisfies ElementFactory, ...overrides };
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
        bots: [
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
        bots: [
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
              { execId: "exec-1", execSession: "sess-exec-1", role: "dev", status: "running", delivered: false, createdAt: 10 },
              { execId: "exec-2", execSession: "sess-exec-2", role: "review", status: "done", delivered: true, createdAt: 5 },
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
    assert.match(text, /4000 \/ 8000 tokens \(50%\)/);
    const button = findByProp(tree, "data-bot-rollover-button");
    assert.equal(button.length, 1);
    assert.match(textOf(button[0]), /换新段/);
    (button[0]?.props["onClick"] as () => void)();
    assert.deepEqual(rolled, ["sess-planner"], "button requests rollover for this Bot session");
  });

  it("unknown usage and a queued rollover are shown honestly", () => {
    const model = botHeaderModel(headerFixture({ contextTokens: null, usableTokens: null, percent: null, pendingRollover: true }));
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
    assert.match(text, /open/);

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
        CodingRailSections: CodingRailSectionsToken,
        SessionParts: SessionPartsToken,
        commandFn: (s, cmd) => s.contribute({ name: "pi.command-declarations" }, [cmd]),
        pageHoldFn: (s, component) => s.contribute({ name: "page-hold" }, [component]),
        titleFor: (key) => messages.zh[key],
        railSectionComponent: () => null,
        botHeaderComponent: () => null,
        commandHoldComponent: () => null,
      });
      assert.equal(self.contributions[0]?.registry, coding["CodingRailSections"]);
      assert.equal(self.contributions[1]?.registry, transcript["SessionParts"]);
    },
  );
});
