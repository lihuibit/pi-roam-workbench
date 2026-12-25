// PR #9 follow-up (Roam QA, real Pi Roam 1.10.0 `--pi e2e` + desktop
// browser): the Coding App never renders `SessionParts` `slot:
// "header"` (`placed === false` there → `SessionTitle` instead), so
// the Bot header wrapper — and its `useCommand(rolloverCmd)` — never
// mounted in a Bot chat: no Bot Header, no memory panels, no steward
// status, no Rollover button, no Ctrl+K "Start new segment".
// Regressions covered here:
//  1. Registration: `SessionParts` carries BOTH the header item and
//     the memory side entry (real `sidePart` shape, `commands`
//     mounting the rollover command), plus the `ComposerParts`
//     badge — verified against Pi Roam 1.11.0's contracts
//     (`plugins/transcript/contract.web.ts`: `sidePart`,
//     `SideCommandsProps`, `ComposerPart`; `session-commands.tsx`:
//     `SessionCommands` mounts side entries' `commands`).
//  2. `BotSideCommandsWrapper`: Bot-only rollover (non-Bot sessions
//     are a clean no-op) via a top-level `useCommand`.
//  3. `BotComposerBadgeWrapper`: compact Part/Epoch pill on Bot
//     sessions only, press opens the side panel.
//  4. `resolveWorkbenchLocale`: `document.documentElement.lang`
//     wins over `navigator.language`.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { messages, resolveWorkbenchLocale } from "../messages.ts";
import { piRoamPeer } from "../contract.ts";
import {
  BotComposerBadge,
  registerWorkbenchWeb,
  type UiEnv,
} from "../ui.ts";
import {
  ComposerPartsToken,
  FallbackComposerParts,
  WorkbenchMemorySideToken,
  buildSidePartEntry,
  descriptorElementFactory,
} from "../web-host.ts";
import {
  BotComposerBadgeWrapper,
  BotSessionHeaderWrapper,
  BotSideCommandsWrapper,
  subscribeWorkbenchRefresh,
  type WebWrapperDeps,
} from "../web-wrappers.ts";
import type { BotHeaderView } from "../contract.ts";

// ---------------------------------------------------------------------------
// Descriptor walking (headless element trees)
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

function findByDataAttr(node: unknown, attr: string): Descriptor | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByDataAttr(child, attr);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isDescriptor(node)) return null;
  if (attr in node.props) return node;
  for (const child of node.children) {
    const found = findByDataAttr(child, attr);
    if (found !== null) return found;
  }
  return null;
}

function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isDescriptor(node)) return node.children.map(textOf).join("");
  return "";
}

const HEADER: BotHeaderView = {
  botId: "planner",
  workspaceId: "ws-a",
  sessionId: "sess-1",
  part: 2,
  epoch: 3,
  contextTokens: 100,
  usableTokens: 1000,
  percent: 10,
  pendingRollover: false,
};

// ---------------------------------------------------------------------------
// Fake hooks (same pattern as hotfix-pr9.test.ts)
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

function fakeDeps(
  hooks: FakeHooks,
  plain: Plain,
  extra: Partial<WebWrapperDeps> = {},
): WebWrapperDeps {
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

// ---------------------------------------------------------------------------
// 1. Registration: header + side + composer
// ---------------------------------------------------------------------------

describe("PR #9b: web registration carries header, side entry (with commands) and composer badge", () => {
  it("SessionParts contributes slot header AND slot side; ComposerParts contributes the below badge", () => {
    const contributions: Array<{ token: unknown; value: unknown }> = [];
    const self = {
      contribute(token: unknown, value: unknown): void {
        contributions.push({ token, value });
      },
    };
    const commandsDeclared: unknown[] = [];
    const sideComponent = (): null => null;
    const sideCommandsComponent = (): null => null;
    const badgeComponent = (): null => null;
    const registration = registerWorkbenchWeb(self, {
      CodingRailSections: { name: "fake-rail-sections" },
      SessionParts: { name: "fake-session-parts" },
      commandFn: (_self, cmd) => {
        commandsDeclared.push(cmd);
      },
      pageHoldFn: () => undefined,
      titleFor: (key) => messages.en[key],
      railSectionComponent: sideComponent,
      botHeaderComponent: sideComponent,
      commandHoldComponent: sideComponent,
      botSideComponent: sideComponent,
      botSideCommandsComponent: sideCommandsComponent,
      sidePartFactory: buildSidePartEntry,
      sideToken: WorkbenchMemorySideToken,
      sideIcon: () => null,
      composerBadgeComponent: badgeComponent,
      // Capture instead of the real registrar: the peer's
      // `composerPart()` needs a real chord FacetSelf (`collect`),
      // which the buildFacet suite exercises end-to-end; here the
      // entry shape is what is under test.
      composerPartFn: (_self, part) => {
        contributions.push({ token: ComposerPartsToken, value: [part] });
      },
    });

    const partsContribution = contributions.find(
      (entry) => (entry.token as { name?: string })?.name === "fake-session-parts",
    );
    assert.ok(partsContribution, "SessionParts contribution present");
    const parts = partsContribution.value as Array<Record<string, unknown>>;
    const header = parts.find((part) => part["slot"] === "header");
    const side = parts.find((part) => part["slot"] === "side");
    assert.ok(header, "header slot registered (placed contexts)");
    assert.equal(header["part"], "lihui.workbench.bot-header");
    assert.ok(side, "side slot registered (Coding App renders this one)");
    assert.equal(side["part"], "lihui.workbench.memory");
    // The real `sidePart` builder wraps the component in its host
    // shim (`Hosted`, parsing the route); the headless twin passes
    // the component through. Either way it draws the Bot wrapper.
    assert.equal(typeof side["component"], "function", "side entry component present");
    if (side["component"] === sideComponent) {
      // Headless twin: passthrough confirmed.
    } else {
      assert.notEqual(side["component"], sideCommandsComponent);
    }
    assert.equal(side["placement"], "beside");
    assert.equal(side["opens"], "menu", "offered in the area's + menu");
    assert.equal(side["tabs"], "one");
    assert.equal(side["keepMounted"], false);
    assert.deepEqual((side["pieceOf"] as () => unknown)(), [], "no route segments (value undefined)");
    assert.equal(
      (side["tabTitle"] as (piece: readonly string[]) => unknown)([]),
      undefined,
    );
    assert.equal(typeof side["commands"], "function", "commands mount Ctrl+K handlers via SessionCommands");
    assert.equal(registration.botSidePart, "lihui.workbench.memory");
    assert.equal(registration.botHeaderPart, "lihui.workbench.bot-header");

    const composerContribution = contributions.find((entry) => entry.token === ComposerPartsToken);
    assert.ok(composerContribution, "ComposerParts contribution present");
    const composerParts = composerContribution.value as Array<Record<string, unknown>>;
    const badge = composerParts.find((part) => part["slot"] === "below");
    assert.ok(badge, "composer badge registered in the below slot");
    assert.equal(badge["part"], "lihui.workbench.composer-badge");
    assert.equal(badge["component"], badgeComponent);
    assert.equal(registration.composerBadgePart, "lihui.workbench.composer-badge");

    // Headless fallback token identity (standalone): same name+version.
    if (ComposerPartsToken === FallbackComposerParts) {
      assert.equal((FallbackComposerParts as { name: string }).name, "pi.transcript.composer-parts");
    }
  });

  it("without side/composer deps: header only, nulls reported (backward-compatible callers)", () => {
    const contributions: Array<{ token: unknown; value: unknown }> = [];
    const self = {
      contribute(token: unknown, value: unknown): void {
        contributions.push({ token, value });
      },
    };
    const registration = registerWorkbenchWeb(self, {
      CodingRailSections: { name: "fake-rail-sections" },
      SessionParts: { name: "fake-session-parts" },
      commandFn: () => undefined,
      pageHoldFn: () => undefined,
      titleFor: (key) => messages.en[key],
      railSectionComponent: () => null,
      botHeaderComponent: () => null,
      commandHoldComponent: () => null,
    });
    assert.equal(registration.botSidePart, null);
    assert.equal(registration.composerBadgePart, null);
    const partsContribution = contributions.find(
      (entry) => (entry.token as { name?: string })?.name === "fake-session-parts",
    );
    const parts = partsContribution!.value as Array<Record<string, unknown>>;
    assert.equal(parts.length, 1);
    assert.equal(parts[0]?.["slot"], "header");
  });

  it("buildSidePartEntry headless twin: commands host wrapper opens via side.open(token)", () => {
    const commandsComponent = (): null => null;
    const entry = buildSidePartEntry({
      token: WorkbenchMemorySideToken,
      title: "Memory",
      icon: () => null,
      component: () => null,
      commands: commandsComponent,
    }) as Record<string, unknown>;
    if (entry["slot"] !== "side") return; // real peer builder used: shape covered above.
    const opened: unknown[] = [];
    const side = {
      open: (token: unknown, value?: unknown, options?: unknown): void => {
        opened.push([token, value, options]);
      },
    };
    const hosted = entry["commands"] as (props: {
      session: string;
      conversation: string;
      side: typeof side;
    }) => Descriptor;
    const drawn = hosted({ session: "sess-1", conversation: "conv-1", side });
    assert.equal(drawn.type, commandsComponent, "host wrapper draws the plugin commands component");
    assert.equal(drawn.props["session"], "sess-1");
    assert.equal(drawn.props["conversation"], "conv-1");
    (drawn.props["open"] as (value?: unknown) => void)();
    assert.deepEqual(opened, [[WorkbenchMemorySideToken, undefined, undefined]]);
  });
});

// ---------------------------------------------------------------------------
// 2. Side commands wrapper: Bot-only rollover
// ---------------------------------------------------------------------------

describe("PR #9b: BotSideCommandsWrapper mounts Ctrl+K rollover, Bot sessions only", () => {
  it("handler probes botHeader then requests rollover (Bot session)", async () => {
    const hooks = new FakeHooks();
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    let heard = 0;
    const unsubscribe = subscribeWorkbenchRefresh(() => {
      heard += 1;
    });
    const plain: Plain = {
      botHeader: async (args) => {
        calls.push({ method: "botHeader", args });
        return HEADER;
      },
      requestBotRollover: async (args) => {
        calls.push({ method: "requestBotRollover", args });
        return HEADER;
      },
    };
    const registrations: Array<{ cmd: unknown; handler: unknown }> = [];
    const deps = fakeDeps(hooks, plain, {
      useCommand: (cmd, handler) => {
        registrations.push({ cmd, handler });
      },
    });
    try {
      hooks.beginRender();
      const drawn = BotSideCommandsWrapper({ session: "sess-1", conversation: "conv-1" }, deps);
      assert.equal(drawn, null, "commands component draws nothing");
      const registration = registrations.find(
        (entry) => (entry.cmd as { id?: string })?.id === "lihui.workbench.rollover",
      );
      assert.ok(registration, "rollover command mounted at top level via useCommand");
      await (registration.handler as () => Promise<void> | void)();
      await flush();
      assert.deepEqual(calls, [
        { method: "botHeader", args: { sessionId: "sess-1" } },
        { method: "requestBotRollover", args: { sessionId: "sess-1", reason: "manual" } },
        // PR-13: bounded poll until the worker executes the rollover.
        { method: "botHeader", args: { sessionId: "sess-1" } },
      ]);
      assert.ok(heard >= 1, "refresh notified after rollover");
    } finally {
      unsubscribe();
    }
  });

  it("non-Bot session: probe refuses (Unknown bot session) and rollover never fires", async () => {
    const hooks = new FakeHooks();
    const calls: string[] = [];
    const plain: Plain = {
      botHeader: async () => {
        calls.push("botHeader");
        throw new Error("Unknown bot session: sess-x");
      },
      requestBotRollover: async () => {
        calls.push("requestBotRollover");
        return HEADER;
      },
    };
    const registrations: Array<{ cmd: unknown; handler: unknown }> = [];
    const deps = fakeDeps(hooks, plain, {
      useCommand: (cmd, handler) => {
        registrations.push({ cmd, handler });
      },
    });
    hooks.beginRender();
    BotSideCommandsWrapper({ session: "sess-x" }, deps);
    const registration = registrations.find(
      (entry) => (entry.cmd as { id?: string })?.id === "lihui.workbench.rollover",
    );
    assert.ok(registration);
    await (registration.handler as () => Promise<void> | void)();
    await flush();
    assert.deepEqual(calls, ["botHeader"], "non-Bot session untouched: no rollover request");
  });
});

// ---------------------------------------------------------------------------
// 3. Composer badge wrapper + presentational
// ---------------------------------------------------------------------------

describe("PR #9b: BotComposerBadgeWrapper shows the Part/Epoch pill on Bot sessions only", () => {
  it("presentational badge: part/epoch/usage + press target; null without a header", () => {
    const env: UiEnv = { h: descriptorElementFactory, locale: "en" };
    let pressed = "";
    const badge = BotComposerBadge(
      { session: "sess-1", header: HEADER },
      { ...env, onComposerPress: (sessionId) => { pressed = sessionId; } },
    );
    assert.ok(findByDataAttr(badge, "data-bot-composer-badge"), "badge rendered");
    assert.match(textOf(findByDataAttr(badge, "data-bot-composer-part")), /Part 2 · Epoch 3/);
    assert.match(textOf(findByDataAttr(badge, "data-bot-composer-usage")), /10% · 100 \/ 1K/);
    const press = findByDataAttr(badge, "data-bot-composer-press");
    assert.ok(press, "press target rendered");
    (press.props["onClick"] as () => void)();
    assert.equal(pressed, "sess-1");
    assert.equal(BotComposerBadge({ session: "sess-1", header: null }, env), null);
    assert.equal(BotComposerBadge({ session: "sess-1" }, env), null);
  });

  it("wrapper: Bot session draws badge, press opens the side panel via useSessionSide", async () => {
    const hooks = new FakeHooks();
    const plain: Plain = { botHeader: async () => HEADER };
    const opened: unknown[] = [];
    const deps = fakeDeps(hooks, plain, {
      locale: "en",
      useSessionSide: () => ({
        open: (token: unknown) => {
          opened.push(token);
        },
      }),
    });
    hooks.beginRender();
    BotComposerBadgeWrapper({ where: { session: "sess-1" } }, deps);
    hooks.runEffects();
    await flush();
    hooks.beginRender();
    const drawn = BotComposerBadgeWrapper({ where: { session: "sess-1" } }, deps);
    assert.ok(findByDataAttr(drawn, "data-bot-composer-badge"), "badge drawn for a Bot session");
    const press = findByDataAttr(drawn, "data-bot-composer-press");
    assert.ok(press);
    (press.props["onClick"] as () => void)();
    assert.deepEqual(opened, [WorkbenchMemorySideToken], "press opens the memory side entry");
  });

  it("wrapper: non-Bot session and session-less composer render nothing", async () => {
    const hooks = new FakeHooks();
    const plain: Plain = {
      botHeader: async () => {
        throw new Error("Unknown bot session: sess-x");
      },
    };
    const deps = fakeDeps(hooks, plain, { locale: "en", useSessionSide: () => undefined });
    hooks.beginRender();
    BotComposerBadgeWrapper({ where: { session: "sess-x" } }, deps);
    hooks.runEffects();
    await flush();
    hooks.beginRender();
    assert.equal(BotComposerBadgeWrapper({ where: { session: "sess-x" } }, deps), null);

    hooks.beginRender();
    assert.equal(BotComposerBadgeWrapper({ where: {} }, deps), null, "no session (new-session composer): nothing");
    hooks.beginRender();
    assert.equal(BotComposerBadgeWrapper({}, deps), null);
  });
});

// ---------------------------------------------------------------------------
// 4. Locale: documentElement.lang first
// ---------------------------------------------------------------------------

describe("PR #9b: resolveWorkbenchLocale prefers document.documentElement.lang", () => {
  function withGlobals(
    docLang: string | undefined,
    navLang: string | undefined,
    run: () => void,
  ): void {
    const g = globalThis as Record<string, unknown>;
    const prevDoc = Object.getOwnPropertyDescriptor(g, "document");
    const prevNav = Object.getOwnPropertyDescriptor(g, "navigator");
    try {
      if (docLang === undefined) {
        delete g["document"];
      } else {
        Object.defineProperty(g, "document", {
          value: { documentElement: { lang: docLang } },
          configurable: true,
          writable: true,
        });
      }
      Object.defineProperty(g, "navigator", {
        value: navLang === undefined ? undefined : { language: navLang },
        configurable: true,
        writable: true,
      });
      run();
    } finally {
      if (prevDoc === undefined) delete g["document"];
      else Object.defineProperty(g, "document", prevDoc);
      if (prevNav === undefined) delete g["navigator"];
      else Object.defineProperty(g, "navigator", prevNav);
    }
  }

  it("doc lang zh beats navigator en; doc lang en beats navigator zh", () => {
    withGlobals("zh-CN", "en-US", () => assert.equal(resolveWorkbenchLocale(), "zh"));
    withGlobals("en-US", "zh-CN", () => assert.equal(resolveWorkbenchLocale(), "en"));
  });

  it("empty doc lang falls back to navigator; neither falls back to en", () => {
    withGlobals("", "zh-CN", () => assert.equal(resolveWorkbenchLocale(), "zh"));
    withGlobals(undefined, "zh-CN", () => assert.equal(resolveWorkbenchLocale(), "zh"));
    withGlobals(undefined, "fr-FR", () => assert.equal(resolveWorkbenchLocale(), "en"));
    withGlobals(undefined, undefined, () => assert.equal(resolveWorkbenchLocale(), "en"));
  });

  it("explicit locale still wins over both", () => {
    withGlobals("zh-CN", "zh-CN", () => assert.equal(resolveWorkbenchLocale("en"), "en"));
  });
});

// ---------------------------------------------------------------------------
// 5. Real React 19 + jsdom (peer installed): side panel + commands + badge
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

describe("PR #9b: side panel, SessionCommands rollover and composer badge render in real React 19 (peer installed)", () => {
  it(
    "BotSessionHeaderWrapper with side props renders header+panels; commands wrapper fires rollover; badge presses open the side",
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
      }
      const dom = new JSDOM(
        '<!doctype html><html><body><div id="side-root"></div><div id="badge-root"></div></body></html>',
        { url: "http://localhost/", pretendToBeVisual: true },
      );
      const win = dom.window as unknown as Record<string, unknown>;
      const globals = globalThis as Record<string, unknown>;
      for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "Element", "Node", "DocumentFragment", "Event", "MutationObserver", "getComputedStyle"]) {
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
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const plain: Plain = {
        botHeader: async (args) => {
          calls.push({ method: "botHeader", args });
          assert.equal(args["sessionId"], "sess-1");
          return HEADER;
        },
        readLayeredConventions: async (args) => {
          calls.push({ method: "readLayeredConventions", args });
          return { botId: "planner", workspaceId: "ws-a", global: "", workspace: "", bot: "- rule" };
          },
        cognitionPanel: async (args) => {
          calls.push({ method: "cognitionPanel", args });
          return { botId: "planner", current: "# v1", history: [], pendingChecks: [] };
        },
        requestBotRollover: async (args) => {
          calls.push({ method: "requestBotRollover", args });
          return HEADER;
        },
        workbenchSnapshot: async () => ({
          workspaces: [
            {
              workspace: { workspaceId: "ws-a", name: "Alpha", dir: "/tmp/a", defaultDevModel: null, defaultReviewModel: null, agentsMdPath: null },
              bots: [
                {
                  bot: { botId: "planner", name: "Planner", role: "负责派活", workspaceId: "ws-a", mainModel: null, reflectModel: null, sessionId: "sess-1" },
                  session: null,
                  executions: [],
                },
              ],
              agentSessions: [],
            },
          ],
        }),
        saveLayerConventions: async (args) => {
          calls.push({ method: "saveLayerConventions", args });
          return { botId: "planner", workspaceId: "ws-a", layer: args["layer"], content: args["content"], eventId: 5 };
        },
        updateBotProfile: async (args) => {
          calls.push({ method: "updateBotProfile", args });
          return { ...HEADER, botId: "planner" };
        },
      };
      const registrations: Array<{ cmd: unknown; handler: unknown }> = [];
      const openedSide: unknown[] = [];
      const deps: WebWrapperDeps = {
        locale: "en",
        useHeld: () => {
          React.useState(0);
          return { kind: "ready", held: { plain } };
        },
        useState: React.useState,
        useEffect: React.useEffect,
        useCommand: (cmd, handler) => {
          registrations.push({ cmd, handler });
        },
        useSessionSide: () => ({
          open: (token: unknown) => {
            openedSide.push(token);
          },
        }),
        createElement: React.createElement as WebWrapperDeps["createElement"],
      };
      const doc = globals["document"] as unknown as FakeDoc;
      // The side panel exactly as the host's `sidePart` Hosted renders
      // it: `{ session, conversation, route }`.
      const SidePanel = (props: { session: string }): unknown =>
        BotSessionHeaderWrapper(
          { session: props.session, conversation: "conv-1", route: { value: undefined } } as never,
          deps,
        );
      const Commands = (props: { session: string }): unknown =>
        BotSideCommandsWrapper({ session: props.session, conversation: "conv-1" }, deps);
      const Badge = (): unknown => BotComposerBadgeWrapper({ where: { session: "sess-1" } }, deps);

      const sideContainer = doc.getElementById("side-root")!;
      const badgeContainer = doc.getElementById("badge-root")!;
      const sideRoot = createRoot(sideContainer);
      const badgeRoot = createRoot(badgeContainer);
      try {
        await act(async () => {
          sideRoot.render(
            React.createElement(
              "div",
              null,
              React.createElement(SidePanel, { session: "sess-1" }),
              React.createElement(Commands, { session: "sess-1" }),
            ),
          );
        });
        assert.ok(sideContainer.querySelector("[data-bot-header]"), "Bot header rendered through the side entry");
        assert.ok(sideContainer.querySelector("[data-conventions-panel]"), "conventions panel rendered in the side entry");
        assert.ok(sideContainer.querySelector("[data-cognition-panel]"), "cognition panel rendered in the side entry");
        assert.ok(sideContainer.querySelector("[data-bot-rollover-button]"), "rollover button present in the side entry");

        // `SessionCommands` mounted the side entry's commands: firing
        // the registered rollover handler probes + rolls over.
        const rolloverReg = registrations.find(
          (entry) => (entry.cmd as { id?: string })?.id === "lihui.workbench.rollover",
        );
        assert.ok(rolloverReg, "rollover command mounted by the side commands component");
        const rolloversBefore = calls.filter((c) => c.method === "requestBotRollover").length;
        await act(async () => {
          (rolloverReg.handler as () => void)();
        });
        assert.equal(
          calls.filter((c) => c.method === "requestBotRollover").length,
          rolloversBefore + 1,
          "Ctrl+K rollover fired through SessionCommands-mounted commands",
        );

        // Composer badge: pill visible, press opens the side entry.
        await act(async () => {
          badgeRoot.render(React.createElement(Badge));
        });
        const badgeEl = badgeContainer.querySelector("[data-bot-composer-badge]");
        assert.ok(badgeEl, "composer badge drawn for the Bot session");
        assert.match(badgeEl.textContent ?? "", /Part 2 · Epoch 3/);
        await act(async () => {
          badgeContainer.querySelector("[data-bot-composer-press]")!.click();
        });
        assert.deepEqual(openedSide, [WorkbenchMemorySideToken], "badge press opens the memory side panel");
      } finally {
        await act(async () => {
          sideRoot.unmount();
          badgeRoot.unmount();
        });
        (win.close as (() => void) | undefined)?.();
      }
    },
  );
});
