// PR #15 regression tests:
// 1. Chord `Reference.state` is the lifecycle `RefState` watchable
//    (`{ kind: "live" }`, …), NOT the contract state — `sessionModelInfo`
//    must read `ref.model` FIRST and only fall back to a `ref.state`
//    that actually carries a `"model"` property. The pre-PR15 code read
//    `ref.state` first, short-circuited on the live RefState, and
//    returned `null` on real Pi Roam 1.10/1.11 every time.
// 2. The Session panel Model row (via `botHeader.effectiveModel`)
//    shows the bound session's composer-selected model when
//    `bot.mainModel` is null, instead of `(none)`.
// 3. `.wb-k` / `.wb-v` wrapping rules in the static stylesheet.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { createPiRoamSessionHost } from "../piroam-host.ts";
import { botHeaderModel } from "../ui.ts";
import {
  WorkbenchApp,
  initialWorkbenchAppModalValues,
  type WorkbenchAppEnv,
  type WorkbenchAppProps,
} from "../app-ui.ts";
import { descriptorElementFactory } from "../web-host.ts";
import type { BotHeaderView, WorkbenchSnapshot } from "../contract.ts";
import { createTempWorkbench, type TempWorkbench } from "./helpers.ts";

// ---------------------------------------------------------------------------
// Chord-shaped watchable fakes
// ---------------------------------------------------------------------------

interface WatchableState {
  watchCalls: number;
  stopCalls: number;
}

function makeWatchable(
  value: unknown,
  options: { stopError?: Error | undefined } = {},
): { holder: { watch: (ctx: unknown) => Promise<{ value: unknown; stop: () => Promise<void> }> }; state: WatchableState } {
  const state: WatchableState = { watchCalls: 0, stopCalls: 0 };
  const holder = {
    async watch(_ctx: unknown) {
      state.watchCalls += 1;
      return {
        value,
        async stop(): Promise<void> {
          state.stopCalls += 1;
          if (options.stopError) throw options.stopError;
        },
      };
    },
  };
  return { holder, state };
}

const CONVERSATION_CHOICE = { name: "test.conversation-choice" };
const SELECTED = {
  provider: "e699d1ae-1111-2222-3333-444444444444",
  model: "workbuddy/hy4.1-flash",
  thinking: "medium",
};

function hostWithRef(ref: unknown) {
  const root = {
    async get(contract: { name?: unknown }, _params: Record<string, unknown>): Promise<unknown> {
      assert.equal(contract.name, CONVERSATION_CHOICE.name);
      return ref;
    },
  };
  return createPiRoamSessionHost({
    conversationChoiceContract: CONVERSATION_CHOICE,
    rootFn: async (fn: (root: any) => Promise<unknown>) => fn(root),
    rootMainConversationKey: "ROOT_MAIN_TEST",
    context: () => ({}),
  } as never);
}

describe("PR #15 sessionModelInfo: Chord RefState never shadows ref.model", () => {
  it("reads ref.model first when ref.state is the live RefState (real Pi Roam shape)", async () => {
    const model = makeWatchable(SELECTED);
    const refState = makeWatchable({ kind: "live" });
    const host = hostWithRef({ state: refState.holder, model: model.holder });
    const info = await host.sessionModelInfo?.("sess-1");
    assert.deepEqual(info, { choice: SELECTED }, "selected model returned, not null");
    assert.equal(model.state.watchCalls, 1, "ref.model watched exactly once");
    assert.equal(model.state.stopCalls, 1, "ref.model watch stopped (awaited) before returning — no leak");
    assert.equal(refState.state.watchCalls, 0, "model-first: the RefState watchable is never even read");
  });

  it("ref.model watching null alongside a live RefState yields { choice: null }", async () => {
    const model = makeWatchable(null);
    const refState = makeWatchable({ kind: "live" });
    const host = hostWithRef({ state: refState.holder, model: model.holder });
    assert.deepEqual(await host.sessionModelInfo?.("sess-1"), { choice: null });
    assert.equal(model.state.stopCalls, 1, "null-model watch still stopped cleanly");
  });

  it("a lone live RefState with no model member is never treated as a model choice", async () => {
    for (const kind of ["live", "loading", "failed", "released"]) {
      const refState = makeWatchable({ kind });
      const host = hostWithRef({ state: refState.holder });
      assert.deepEqual(
        await host.sessionModelInfo?.("sess-1"),
        { choice: null },
        `RefState { kind: "${kind}" } must not become a choice`,
      );
      assert.equal(refState.state.stopCalls, 1, "fallback state watch stopped cleanly");
    }
  });

  it("legacy fallback: absent ref.model + ref.state carrying a { model, name, archived } state still resolves", async () => {
    const legacyState = makeWatchable({
      model: { provider: "acme", model: "dev-1", thinking: "low" },
      name: "Main chat",
      archived: false,
    });
    const host = hostWithRef({ state: legacyState.holder });
    assert.deepEqual(await host.sessionModelInfo?.("sess-1"), {
      choice: { provider: "acme", model: "dev-1", thinking: "low" },
    });
    assert.equal(legacyState.state.stopCalls, 1);

    // Bare choice object held directly on state also resolves.
    const bareState = makeWatchable({ provider: "acme", model: "dev-2" });
    const host2 = hostWithRef({ state: bareState.holder });
    assert.deepEqual(await host2.sessionModelInfo?.("sess-1"), {
      choice: { provider: "acme", model: "dev-2" },
    });
  });

  it("plain holders (`.value` / raw value) resolve without any watch", async () => {
    const viaValue = hostWithRef({
      state: { value: { kind: "live" } },
      model: { value: SELECTED },
    });
    assert.deepEqual(await viaValue.sessionModelInfo?.("sess-1"), { choice: SELECTED });

    const raw = hostWithRef({ state: { kind: "live" }, model: SELECTED });
    assert.deepEqual(await raw.sessionModelInfo?.("sess-1"), { choice: SELECTED });
  });

  it("a throwing/rejecting watch stop never masks the read or throws", async () => {
    const model = makeWatchable(SELECTED, { stopError: new Error("stop exploded") });
    const host = hostWithRef({ state: makeWatchable({ kind: "live" }).holder, model: model.holder });
    assert.deepEqual(await host.sessionModelInfo?.("sess-1"), { choice: SELECTED });
    assert.equal(model.state.stopCalls, 1, "stop was attempted exactly once");
  });
});

// ---------------------------------------------------------------------------
// botHeader effective model + Session panel display
// ---------------------------------------------------------------------------

async function setupBot(
  tmp: TempWorkbench,
  botId = "planner",
  extra: { mainModel?: string | null; reflectModel?: string | null } = {},
): Promise<{ sessionId: string }> {
  tmp.server.store.registerBot({
    botId,
    name: botId,
    workspaceId: "ws-a",
    ...(extra.mainModel !== undefined ? { mainModel: extra.mainModel } : {}),
    ...(extra.reflectModel !== undefined ? { reflectModel: extra.reflectModel } : {}),
  });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  return { sessionId: bot.sessionId };
}

describe("PR #15 botHeader effective model", () => {
  it("shows the bound session's selected model when mainModel is null (never bare null)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice: SELECTED });
      const header = await tmp.server.botHeader(sessionId);
      assert.equal(
        header.effectiveModel,
        "e699d1ae-1111-2222-3333-444444444444/workbuddy/hy4.1-flash",
      );
      assert.equal(
        botHeaderModel(header, "en").effectiveModel,
        "e699d1ae-1111-2222-3333-444444444444/workbuddy/hy4.1-flash",
        "view-model carries the effective model through",
      );
      // Reflection status agrees (Memory tab parity).
      assert.equal(
        (await tmp.server.reflectionStatus("planner")).reflectModel,
        "e699d1ae-1111-2222-3333-444444444444/workbuddy/hy4.1-flash",
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("configured mainModel wins over the session selection; neither yields null", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp, "planner", { mainModel: "main/model" });
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice: SELECTED });
      assert.equal((await tmp.server.botHeader(sessionId)).effectiveModel, "main/model");

      tmp.server.store.updateBot("planner", { mainModel: null });
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice: null });
      assert.equal((await tmp.server.botHeader(sessionId)).effectiveModel, null);

      tmp.fakeHost.modelInfoBySession.delete(sessionId);
      assert.equal((await tmp.server.botHeader(sessionId)).effectiveModel, null);
    } finally {
      tmp.cleanup();
    }
  });
});

// -- Descriptor walking (mirrors workbench-app.test.ts) ----------------------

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

function findByData(node: unknown, attr: string): Descriptor | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByData(child, attr);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isDescriptor(node)) return null;
  if (attr in node.props) return node;
  for (const child of node.children) {
    const found = findByData(child, attr);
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

function panelProps(
  overrides: Partial<WorkbenchAppProps>,
  botMainModel: string | null,
): WorkbenchAppProps {
  const snapshot: WorkbenchSnapshot = {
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
              role: "",
              workspaceId: "ws-a",
              mainModel: botMainModel,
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
  return {
    snapshot,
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
    header: null,
    conventions: { botId: "pm", content: "" },
    conventionsDraft: null,
    cognition: { botId: "pm", current: "", history: [], pendingChecks: [] },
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
    locale: "en",
    ...overrides,
  };
}

const PANEL_ENV: WorkbenchAppEnv = { h: descriptorElementFactory, locale: "en", icons: {} };

function headerWith(effectiveModel: string | null | undefined): BotHeaderView {
  return {
    botId: "pm",
    workspaceId: "ws-a",
    sessionId: "sess-pm",
    part: 1,
    epoch: 1,
    contextTokens: null,
    usableTokens: null,
    percent: null,
    pendingRollover: false,
    ...(effectiveModel !== undefined ? { effectiveModel } : {}),
  };
}

describe("PR #15 Session panel Model row", () => {
  it("shows header.effectiveModel when bot.mainModel is null (composer selection, not (none))", () => {
    const selected = "e699d1ae-1111-2222-3333-444444444444/workbuddy/hy4.1-flash";
    const tree = WorkbenchApp(
      panelProps({ header: headerWith(selected) }, null),
      PANEL_ENV,
    );
    const row = findByData(tree, "data-session-model");
    assert.ok(row, "session model value rendered");
    // PR #16 §4: provider-UUID prefix stripped for display; full raw in title.
    assert.equal(textOf(row), "workbuddy/hy4.1-flash");
    assert.equal(row.props["title"], selected);
  });

  it("falls back to bot.mainModel for headers without effectiveModel, then (none)", () => {
    const withMain = WorkbenchApp(
      panelProps({ header: headerWith(undefined) }, "main-model"),
      PANEL_ENV,
    );
    assert.equal(textOf(findByData(withMain, "data-session-model")), "main-model");

    const neither = WorkbenchApp(
      panelProps({ header: headerWith(null) }, null),
      PANEL_ENV,
    );
    assert.equal(textOf(findByData(neither, "data-session-model")), "(none)");
  });
});

// ---------------------------------------------------------------------------
// CSS: KV label/value wrapping (static stylesheet, zero inline <style>)
// ---------------------------------------------------------------------------

describe("PR #15 reflection/KV wrapping in workbench-app.css", () => {
  it(".wb-k never wraps or shrinks; .wb-v wraps anywhere within the rail", () => {
    const pluginDir = join(dirname(fileURLToPath(import.meta.url)), "..");
    const css = readFileSync(join(pluginDir, "workbench-app.css"), "utf8");
    assert.match(
      css,
      /\.wb-kv \.wb-k\{[^}]*white-space:\s*nowrap[^}]*flex-shrink:\s*0/,
      ".wb-k keeps its label on one line at full width",
    );
    assert.match(
      css,
      /\.wb-kv \.wb-v\{[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere/,
      ".wb-v can shrink and wrap long error values",
    );
    assert.ok(!css.includes("<style"), "stylesheet only — no inline style markup");
  });
});
