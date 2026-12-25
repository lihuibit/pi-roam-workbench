import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRequire } from "node:module";
import { piRoamPeer } from "../contract.ts";
import {
  BotSessionHeaderWrapper,
  WorkbenchCommandHoldWrapper,
  WorkbenchRailSectionWrapper,
  type WebWrapperDeps,
} from "../web-wrappers.ts";

/**
 * Regression (Roam QA round-2, Must Fix 2): the React wrappers must
 * call `useHeld` at component TOP LEVEL and pass `held.plain` into
 * effects/handlers — calling it inside `useEffect`/click callbacks
 * throws React 19's `Invalid hook call`. This renders the real
 * wrappers with real React 19 (react-dom/client in jsdom) against a
 * hook-ENFORCING fake `useHeld` (it calls a real React hook inside,
 * so any off-render call throws), and drives effect fetches plus
 * rollover/rollback/save clicks through the captured `held.plain`.
 * RPC failures must surface in the DOM, and successful mutations
 * must trigger a refetch.
 *
 * Peer-only (needs installed react/react-dom/jsdom): skipped standalone.
 */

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

interface FakeAct {
  (callback: () => void | Promise<void>): Promise<void>;
}

/** Minimal structural DOM surface (the repo tsconfig has no DOM lib). */
interface FakeElement {
  click: () => void;
  textContent: string | null;
  querySelector: (selector: string) => FakeElement | null;
}
interface FakeDocument {
  getElementById: (id: string) => FakeElement | null;
}


function setDomGlobals(win: Record<string, unknown>): void {
  const globals = globalThis as Record<string, unknown>;
  for (const key of [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLTextAreaElement",
    "Element",
    "Node",
    "DocumentFragment",
    "Event",
    "MutationObserver",
    "getComputedStyle",
  ]) {
    try {
      globals[key] = win[key];
    } catch {
      Object.defineProperty(globalThis, key, { value: win[key], configurable: true });
    }
  }
  globals.IS_REACT_ACT_ENVIRONMENT = true;
}

describe("web wrappers render with hook-enforcing useHeld (peer installed)", () => {
  it(
    "Bot header: top-level useHeld, effect fetch, rollover/rollback/save clicks, surfaced errors, refresh",
    { skip: !peerReady, timeout: 60_000 },
    async () => {
      const React = reactModule as unknown as {
        createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
        useState: <T>(initial: T) => [T, (next: T) => void];
        useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => void;
        act: FakeAct;
      };
      const { JSDOM } = jsdomModule as unknown as {
        JSDOM: new (html: string, options?: Record<string, unknown>) => {
          window: Record<string, unknown>;
        };
      };
      const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
        url: "http://localhost/",
        pretendToBeVisual: true,
      });
      const win = dom.window as unknown as Record<string, unknown>;
      setDomGlobals(win);
      const { createRoot } = reactDomClientModule as unknown as {
        createRoot: (container: unknown) => {
          render: (node: unknown) => void;
          unmount: () => void;
        };
      };
      const act = React.act;

      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      let botHeaderCalls = 0;
      let saveAttempts = 0;
      const headerView = {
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
      const plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
        botHeader: async (args) => {
          botHeaderCalls += 1;
          calls.push({ method: "botHeader", args });
          assert.equal(args.sessionId, "sess-1");
          return headerView;
        },
        readLayeredConventions: async (args) => {
          calls.push({ method: "readLayeredConventions", args });
          return { botId: "planner", workspaceId: "ws-a", global: "", workspace: "", bot: "- rule" };
          },
        cognitionPanel: async (args) => {
          calls.push({ method: "cognitionPanel", args });
          return {
            botId: "planner",
            current: "# v1",
            history: [{ name: "v0.md", content: "# v0" }],
            pendingChecks: [],
          };
        },
        requestBotRollover: async (args) => {
          calls.push({ method: "requestBotRollover", args });
          return { ...headerView, pending_rollover: "manual" };
        },
        rollbackCognition: async (args) => {
          calls.push({ method: "rollbackCognition", args });
          return { botId: "planner", name: args.historyName, panel: {} };
        },
        saveLayerConventions: async (args) => {
          calls.push({ method: "saveLayerConventions", args });
          saveAttempts += 1;
          if (saveAttempts === 1) throw new Error("disk full (test)");
          return { botId: "planner", workspaceId: "ws-a", layer: args.layer, content: args.content, eventId: 9 };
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
        updateBotProfile: async (args) => {
          calls.push({ method: "updateBotProfile", args });
          return { botId: "planner", name: args.name, role: args.profile, workspaceId: "ws-a", mainModel: null, reflectModel: null, sessionId: "sess-1" };
        },
      };
      const heldReads: unknown[] = [];
      // Hook-enforcing fake: calling a real React hook inside makes any
      // off-render (effect/callback) invocation throw Invalid hook call.
      const fakeUseHeld = (_contract: unknown, _params: unknown, read: readonly string[]): unknown => {
        React.useState(0);
        heldReads.push(read);
        return { kind: "ready", held: { plain } };
      };
      const commandRegistrations: Array<{ cmd: unknown; handler: unknown }> = [];
      const deps: WebWrapperDeps = {
        useHeld: fakeUseHeld,
        useState: React.useState,
        useEffect: React.useEffect,
        useCommand: (cmd, handler) => {
          commandRegistrations.push({ cmd, handler });
        },
        createElement: React.createElement as WebWrapperDeps["createElement"],
      };
      const HeaderWithDeps = (props: { session: string }): unknown => BotSessionHeaderWrapper(props, deps);

      const container = (globalThis as unknown as { document: FakeDocument }).document.getElementById("root")!;
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(React.createElement(HeaderWithDeps, { session: "sess-1" }));
        });
        // useHeld ran during render (top level), with [] subscribed members.
        assert.ok(heldReads.length >= 1, "useHeld must be called during render");
        assert.deepEqual(heldReads[0], []);
        // The effect fetched through the captured held.plain.
        assert.ok(botHeaderCalls >= 1, "effect must fetch botHeader via held.plain");
        assert.ok(calls.some((call) => call.method === "readLayeredConventions"));
        assert.ok(calls.some((call) => call.method === "cognitionPanel"));
        const partText = container.querySelector("[data-bot-header-part]")?.textContent ?? "";
        assert.match(partText, /2/);
        assert.match(partText, /3/);
        assert.ok(container.querySelector("[data-conventions-panel]"), "conventions panel rendered");
        assert.ok(container.querySelector("[data-cognition-panel]"), "cognition panel rendered");

        // Rollover button click → held.plain.requestBotRollover({sessionId, reason}).
        const rolloverButton = container.querySelector("[data-bot-rollover-button]");
        assert.ok(rolloverButton, "rollover button rendered for a Bot session");
        await act(async () => {
          rolloverButton.click();
        });
        const rolloverCall = calls.find((call) => call.method === "requestBotRollover");
        assert.deepEqual(rolloverCall?.args, { sessionId: "sess-1", reason: "manual" });

        // Rollback click → held.plain.rollbackCognition({botId, historyName}).
        const rollbackButton = container.querySelector("[data-cognition-rollback]");
        assert.ok(rollbackButton, "rollback button rendered");
        await act(async () => {
          rollbackButton.click();
        });
        const rollbackCall = calls.find((call) => call.method === "rollbackCognition");
        assert.deepEqual(rollbackCall?.args, { botId: "planner", historyName: "v0.md" });

        // Memory panel collapse/expand toggles hide and restore the bodies.
        assert.ok(container.querySelector("[data-conventions-toggle]"), "conventions toggle rendered");
        await act(async () => {
          container.querySelector("[data-conventions-toggle]")!.click();
        });
        assert.equal(container.querySelector("[data-conventions-editor]"), null, "conventions body collapsed");
        await act(async () => {
          container.querySelector("[data-conventions-toggle]")!.click();
        });
        assert.ok(container.querySelector("[data-conventions-editor]"), "conventions body re-expanded");
        assert.ok(container.querySelector("[data-cognition-toggle]"), "cognition toggle rendered");
        await act(async () => {
          container.querySelector("[data-cognition-toggle]")!.click();
        });
        assert.equal(container.querySelector("[data-cognition-current]"), null, "cognition body collapsed");
        await act(async () => {
          container.querySelector("[data-cognition-toggle]")!.click();
        });
        assert.ok(container.querySelector("[data-cognition-current]"), "cognition body re-expanded");

        // Save failure surfaces in the DOM (never swallowed).
        const textarea = container.querySelector("[data-conventions-editor]");
        assert.ok(textarea, "conventions editor rendered");
        await act(async () => {
          textarea.click();
        });
        const saveButton = container.querySelector("[data-conventions-save]");
        assert.ok(saveButton, "save button rendered");
        const headerCallsBeforeSave = botHeaderCalls;
        await act(async () => {
          saveButton.click();
        });
        const errorAfterFailure = container.querySelector("[data-workbench-error]")?.textContent ?? "";
        assert.match(errorAfterFailure, /disk full/);

        // Second save succeeds → error clears and data refreshes (botHeader refetched).
        await act(async () => {
          saveButton.click();
        });
        assert.equal(container.querySelector("[data-workbench-error]"), null, "error clears after successful save");
        assert.ok(botHeaderCalls > headerCallsBeforeSave, "successful save must trigger a refresh");

        // The rollover palette command was mounted at top level too.
        assert.ok(
          commandRegistrations.some(
            (entry) => (entry.cmd as { id?: string })?.id === "lihui.workbench.rollover",
          ),
          "rollover command registered via top-level useCommand",
        );
      } finally {
        await act(async () => {
          root.unmount();
        });
        (win.close as (() => void) | undefined)?.();
      }
    },
  );

  it(
    "rail section: snapshot fetch via held.plain and click-to-open via top-level useLinks",
    { skip: !peerReady, timeout: 60_000 },
    async () => {
      const React = reactModule as unknown as {
        createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
        useState: <T>(initial: T) => [T, (next: T) => void];
        useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => void;
        act: FakeAct;
      };
      const { JSDOM } = jsdomModule as unknown as {
        JSDOM: new (html: string, options?: Record<string, unknown>) => { window: Record<string, unknown> };
      };
      const dom = new JSDOM("<!doctype html><html><body><div id=\"root2\"></div></body></html>", {
        url: "http://localhost/",
        pretendToBeVisual: true,
      });
      const win = dom.window as unknown as Record<string, unknown>;
      setDomGlobals(win);
      const { createRoot } = reactDomClientModule as unknown as {
        createRoot: (container: unknown) => { render: (node: unknown) => void; unmount: () => void };
      };
      const act = React.act;
      const opened: unknown[] = [];
      const plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
        workbenchSnapshot: async () => ({
          workspaces: [
            {
              workspace: {
                workspaceId: "ws-a",
                name: "Alpha",
                dir: "/tmp/alpha",
                defaultDevModel: null,
                defaultReviewModel: null,
                agentsMdPath: null,
              },
              bots: [
                {
                  bot: {
                    botId: "planner",
                    name: "Planner",
                    role: "manager",
                    workspaceId: "ws-a",
                    mainModel: null,
                    reflectModel: null,
                    sessionId: "sess-9",
                  },
                  session: null,
                  executions: [],
                },
              ],
            },
          ],
        }),
      };
      const deps: WebWrapperDeps = {
        useHeld: () => {
          React.useState(0);
          return { kind: "ready", held: { plain } };
        },
        useState: React.useState,
        useEffect: React.useEffect,
        useLinks: () => ({
          open: (target: unknown) => {
            opened.push(target);
          },
        }),
        createElement: React.createElement as WebWrapperDeps["createElement"],
      };
      const RailWithDeps = (): unknown => WorkbenchRailSectionWrapper(undefined, deps);
      const container = (globalThis as unknown as { document: FakeDocument }).document.getElementById("root2")!;
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(React.createElement(RailWithDeps));
        });
        assert.match(container.textContent ?? "", /Alpha/);
        const openButton = container.querySelector("[data-open-session]");
        assert.ok(openButton, "Bot open button rendered");
        await act(async () => {
          openButton.click();
        });
        assert.deepEqual(opened, [{ kind: "workspace", workspace: "sess-9" }]);
      } finally {
        await act(async () => {
          root.unmount();
        });
        (win.close as (() => void) | undefined)?.();
      }
    },
  );

  it(
    "rail empty state: guide + create button opens the inline form, auto-slugs IDs, submits and refreshes",
    { skip: !peerReady, timeout: 60_000 },
    async () => {
      const React = reactModule as unknown as {
        createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
        useState: <T>(initial: T) => [T, (next: T) => void];
        useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => void;
        act: FakeAct;
      };
      const { JSDOM } = jsdomModule as unknown as {
        JSDOM: new (html: string, options?: Record<string, unknown>) => { window: Record<string, unknown> };
      };
      const dom = new JSDOM("<!doctype html><html><body><div id=\"root3\"></div></body></html>", {
        url: "http://localhost/",
        pretendToBeVisual: true,
      });
      const win = dom.window as unknown as Record<string, unknown>;
      setDomGlobals(win);
      const { createRoot } = reactDomClientModule as unknown as {
        createRoot: (container: unknown) => { render: (node: unknown) => void; unmount: () => void };
      };
      const act = React.act;
      let snapshotCalls = 0;
      const created: Array<Record<string, unknown>> = [];
      const plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
        workbenchSnapshot: async () => {
          snapshotCalls += 1;
          if (snapshotCalls === 1) return { workspaces: [] };
          return {
            workspaces: [
              {
                workspace: {
                  workspaceId: "custom-ws",
                  name: "Renamed Project",
                  dir: "/tmp/my-project",
                  defaultDevModel: null,
                  defaultReviewModel: null,
                  agentsMdPath: null,
                },
                bots: [
                  {
                    bot: {
                      botId: "planner-bot",
                      name: "Planner Bot",
                      role: "manager",
                      workspaceId: "custom-ws",
                      mainModel: null,
                      reflectModel: null,
                      sessionId: null,
                    },
                    session: null,
                    executions: [],
                  },
                ],
              },
            ],
          };
        },
        createWorkspaceBot: async (args) => {
          created.push(args);
          return {};
        },
      };
      const deps: WebWrapperDeps = {
        locale: "zh",
        useHeld: () => {
          React.useState(0);
          return { kind: "ready", held: { plain } };
        },
        useState: React.useState,
        useEffect: React.useEffect,
        useLinks: () => ({}),
        createElement: React.createElement as WebWrapperDeps["createElement"],
      };
      const RailWithDeps = (): unknown => WorkbenchRailSectionWrapper(undefined, deps);
      const container = (globalThis as unknown as { document: FakeDocument }).document.getElementById("root3")!;
      const root = createRoot(container);
      const inputOf = (selector: string): { value: string; dispatchEvent: (e: unknown) => void } => {
        const el = container.querySelector(selector) as unknown as
          | { value: string; dispatchEvent: (e: unknown) => void }
          | null;
        assert.ok(el, `${selector} rendered`);
        return el;
      };
      const typeInto = async (selector: string, value: string): Promise<void> => {
        const input = inputOf(selector);
        const proto = (win["HTMLInputElement"] as { prototype: object }).prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        assert.ok(setter, "input value setter present");
        // jsdom lacks `oninput` support detection, so React 19 uses its
        // focus+keyup change fallback — whose focus tracking across
        // inputs is unreliable under jsdom. Set via the native setter
        // (bypassing React's value tracker), dispatch keyup, then call
        // the element's React `onChange` prop directly as a
        // deterministic fallback (idempotent: same value, same handler
        // state). Real browsers take the native input path.
        (input as { focus?: () => void }).focus?.();
        setter.call(input, value);
        await act(async () => {
          input.dispatchEvent(new (win["Event"] as new (type: string, init?: object) => unknown)("keyup", { bubbles: true }));
        });
        const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
        const reactProps = propsKey
          ? (input as unknown as Record<string, { onChange?: (event: unknown) => void } | undefined>)[propsKey]
          : undefined;
        if (typeof reactProps?.onChange === "function") {
          const onChange = reactProps.onChange;
          await act(async () => {
            onChange({ target: input });
          });
        }
      };
      try {
        await act(async () => {
          root.render(React.createElement(RailWithDeps));
        });
        // Empty state: guide + the always-visible create button, no form yet.
        assert.match(container.textContent ?? "", /还没有工作区，点击下方创建第一个 Bot/);
        const toggle = container.querySelector("[data-workbench-create-toggle]");
        assert.ok(toggle, "create toggle rendered in the empty state");
        assert.match(toggle.textContent ?? "", /\+ 新建工作区 \/ 新建 Bot/);
        assert.equal(container.querySelector("[data-create-workspace-name]"), null, "form closed initially");

        await act(async () => {
          toggle.click();
        });
        assert.ok(container.querySelector("[data-create-workspace-name]"), "inline form opened");

        // Auto-slug: names fill the IDs until edited by hand.
        await typeInto("[data-create-workspace-name]", "My Project");
        assert.equal(inputOf("[data-create-workspace-id]").value, "my-project");
        await typeInto("[data-create-bot-name]", "Planner Bot");
        assert.equal(inputOf("[data-create-bot-id]").value, "planner-bot");
        await typeInto("[data-create-workspace-id]", "custom-ws");
        await typeInto("[data-create-workspace-name]", "Renamed Project");
        assert.equal(inputOf("[data-create-workspace-id]").value, "custom-ws", "hand-edited ID locks");
        await typeInto("[data-create-workspace-dir]", "/tmp/my-project");

        const submit = container.querySelector("[data-create-submit]");
        assert.ok(submit, "submit rendered");
        await act(async () => {
          submit.click();
        });
        assert.equal(created.length, 1);
        assert.deepEqual(created[0]?.["input"], {
          workspace: { workspaceId: "custom-ws", name: "Renamed Project", dir: "/tmp/my-project" },
          bot: { botId: "planner-bot", name: "Planner Bot", workspaceId: "custom-ws" },
        });
        assert.ok(snapshotCalls >= 2, "snapshot refreshed after a successful create");
        assert.equal(container.querySelector("[data-create-workspace-name]"), null, "form collapsed after success");
        assert.match(container.textContent ?? "", /Renamed Project/);
        assert.ok(container.querySelector("[data-workbench-create-toggle]"), "toggle still rendered with workspaces");
      } finally {
        await act(async () => {
          root.unmount();
        });
        (win.close as (() => void) | undefined)?.();
      }
    },
  );

  it(
    "command hold: Cmd+K create opens a centered modal (close × + validation + submit)",
    { skip: !peerReady, timeout: 60_000 },
    async () => {
      const React = reactModule as unknown as {
        createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
        useState: <T>(initial: T) => [T, (next: T) => void];
        useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => void;
        act: FakeAct;
      };
      const { JSDOM } = jsdomModule as unknown as {
        JSDOM: new (html: string, options?: Record<string, unknown>) => { window: Record<string, unknown> };
      };
      const dom = new JSDOM("<!doctype html><html><body><div id=\"root4\"></div></body></html>", {
        url: "http://localhost/",
        pretendToBeVisual: true,
      });
      const win = dom.window as unknown as Record<string, unknown>;
      setDomGlobals(win);
      const { createRoot } = reactDomClientModule as unknown as {
        createRoot: (container: unknown) => { render: (node: unknown) => void; unmount: () => void };
      };
      const act = React.act;
      const created: Array<Record<string, unknown>> = [];
      const plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
        workbenchSnapshot: async () => ({ workspaces: [] }),
        createWorkspaceBot: async (args) => {
          created.push(args);
          return {};
        },
      };
      const registrations: Array<{ cmd: unknown; handler: unknown }> = [];
      const deps: WebWrapperDeps = {
        locale: "zh",
        useHeld: () => {
          React.useState(0);
          return { kind: "ready", held: { plain } };
        },
        useState: React.useState,
        useEffect: React.useEffect,
        useCommand: (cmd, handler) => {
          registrations.push({ cmd, handler });
        },
        createElement: React.createElement as WebWrapperDeps["createElement"],
      };
      const HoldWithDeps = (): unknown => WorkbenchCommandHoldWrapper(undefined, deps);
      const container = (globalThis as unknown as { document: FakeDocument }).document.getElementById("root4")!;
      const root = createRoot(container);
      const inputOf = (selector: string): { value: string; dispatchEvent: (e: unknown) => void } => {
        const el = container.querySelector(selector) as unknown as
          | { value: string; dispatchEvent: (e: unknown) => void }
          | null;
        assert.ok(el, `${selector} rendered`);
        return el;
      };
      const typeInto = async (selector: string, value: string): Promise<void> => {
        const input = inputOf(selector);
        const proto = (win["HTMLInputElement"] as { prototype: object }).prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        assert.ok(setter, "input value setter present");
        // jsdom lacks `oninput` support detection, so React 19 uses its
        // focus+keyup change fallback — whose focus tracking across
        // inputs is unreliable under jsdom. Set via the native setter
        // (bypassing React's value tracker), dispatch keyup, then call
        // the element's React `onChange` prop directly as a
        // deterministic fallback (idempotent: same value, same handler
        // state). Real browsers take the native input path.
        (input as { focus?: () => void }).focus?.();
        setter.call(input, value);
        await act(async () => {
          input.dispatchEvent(new (win["Event"] as new (type: string, init?: object) => unknown)("keyup", { bubbles: true }));
        });
        const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
        const reactProps = propsKey
          ? (input as unknown as Record<string, { onChange?: (event: unknown) => void } | undefined>)[propsKey]
          : undefined;
        if (typeof reactProps?.onChange === "function") {
          const onChange = reactProps.onChange;
          await act(async () => {
            onChange({ target: input });
          });
        }
      };
      const openCreate = async (): Promise<void> => {
        const registration = registrations.find(
          (entry) => (entry.cmd as { id?: string })?.id === "lihui.workbench.new-workspace-bot",
        );
        assert.ok(registration, "new-workspace-bot command mounted at top level");
        await act(async () => {
          (registration.handler as () => void)();
        });
      };
      try {
        await act(async () => {
          root.render(React.createElement(HoldWithDeps));
        });
        await openCreate();
        const modal = container.querySelector("[data-workbench-create-modal]") as unknown as
          | { style: { position: string; zIndex: string } }
          | null;
        assert.ok(modal, "modal overlay rendered for the Cmd+K command");
        assert.equal(modal.style.position, "fixed");
        assert.equal(modal.style.zIndex, "1000");
        assert.ok(container.querySelector("[data-create-close]"), "close × rendered");

        // Empty submit: inline validation error, no RPC.
        await act(async () => {
          container.querySelector("[data-create-submit]")!.click();
        });
        assert.match(container.querySelector("[data-workbench-error]")?.textContent ?? "", /请填写工作区名称/);
        assert.equal(created.length, 0);

        await typeInto("[data-create-workspace-name]", "Gamma Project");
        assert.equal(inputOf("[data-create-workspace-id]").value, "gamma-project", "modal form auto-slugs");
        await typeInto("[data-create-workspace-dir]", "/tmp/gamma");
        await typeInto("[data-create-bot-name]", "Critic Bot");
        await act(async () => {
          container.querySelector("[data-create-submit]")!.click();
        });
        assert.deepEqual(created[0]?.["input"], {
          workspace: { workspaceId: "gamma-project", name: "Gamma Project", dir: "/tmp/gamma" },
          bot: { botId: "critic-bot", name: "Critic Bot", workspaceId: "gamma-project" },
        });
        assert.equal(container.querySelector("[data-workbench-create-modal]"), null, "modal closes on success");

        // Reopen and dismiss via the × button.
        await openCreate();
        assert.ok(container.querySelector("[data-workbench-create-modal]"), "modal reopened");
        await act(async () => {
          container.querySelector("[data-create-close]")!.click();
        });
        assert.equal(container.querySelector("[data-workbench-create-modal]"), null, "× closes the modal");
      } finally {
        await act(async () => {
          root.unmount();
        });
        (win.close as (() => void) | undefined)?.();
      }
    },
  );

  it(
    "Cmd+K modal creation refreshes the mounted sidebar via the refresh signal (no remount)",
    { skip: !peerReady, timeout: 60_000 },
    async () => {
      const React = reactModule as unknown as {
        createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
        Fragment: unknown;
        useState: <T>(initial: T) => [T, (next: T) => void];
        useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => void;
        act: FakeAct;
      };
      const { JSDOM } = jsdomModule as unknown as {
        JSDOM: new (html: string, options?: Record<string, unknown>) => { window: Record<string, unknown> };
      };
      const dom = new JSDOM("<!doctype html><html><body><div id=\"root5\"></div></body></html>", {
        url: "http://localhost/",
        pretendToBeVisual: true,
      });
      const win = dom.window as unknown as Record<string, unknown>;
      setDomGlobals(win);
      const { createRoot } = reactDomClientModule as unknown as {
        createRoot: (container: unknown) => { render: (node: unknown) => void; unmount: () => void };
      };
      const act = React.act;
      let snapshotCalls = 0;
      let createdInput: unknown = null;
      const plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
        workbenchSnapshot: async () => {
          snapshotCalls += 1;
          if (createdInput === null) return { workspaces: [] };
          return {
            workspaces: [
              {
                workspace: {
                  workspaceId: "beta-space",
                  name: "Beta Space",
                  dir: "/tmp/beta-space",
                  defaultDevModel: null,
                  defaultReviewModel: null,
                  agentsMdPath: null,
                },
                bots: [
                  {
                    bot: {
                      botId: "beta-bot",
                      name: "Beta Bot",
                      role: "manager",
                      workspaceId: "beta-space",
                      mainModel: null,
                      reflectModel: null,
                      sessionId: null,
                    },
                    session: null,
                    executions: [],
                  },
                ],
              },
            ],
          };
        },
        createWorkspaceBot: async (args) => {
          createdInput = args["input"];
          return {};
        },
        readLayeredConventions: async (args) => ({ botId: args["botId"], workspaceId: "ws-a", global: "", workspace: "", bot: "- rule" }),
      };
      const registrations: Array<{ cmd: unknown; handler: unknown }> = [];
      const deps: WebWrapperDeps = {
        locale: "zh",
        useHeld: () => {
          React.useState(0);
          return { kind: "ready", held: { plain } };
        },
        useState: React.useState,
        useEffect: React.useEffect,
        useCommand: (cmd, handler) => {
          registrations.push({ cmd, handler });
        },
        useLinks: () => ({}),
        createElement: React.createElement as WebWrapperDeps["createElement"],
      };
      const RailWithDeps = (): unknown => WorkbenchRailSectionWrapper(undefined, deps);
      const HoldWithDeps = (): unknown => WorkbenchCommandHoldWrapper(undefined, deps);
      const BothWithDeps = (): unknown =>
        React.createElement(React.Fragment, null, React.createElement(RailWithDeps), React.createElement(HoldWithDeps));
      const container = (globalThis as unknown as { document: FakeDocument }).document.getElementById("root5")!;
      const root = createRoot(container);
      const inputOf = (selector: string): { value: string; dispatchEvent: (e: unknown) => void } => {
        const el = container.querySelector(selector) as unknown as
          | { value: string; dispatchEvent: (e: unknown) => void }
          | null;
        assert.ok(el, `${selector} rendered`);
        return el;
      };
      const typeInto = async (selector: string, value: string): Promise<void> => {
        const input = inputOf(selector);
        const proto = (win["HTMLInputElement"] as { prototype: object }).prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        assert.ok(setter, "input value setter present");
        (input as { focus?: () => void }).focus?.();
        setter.call(input, value);
        await act(async () => {
          input.dispatchEvent(new (win["Event"] as new (type: string, init?: object) => unknown)("keyup", { bubbles: true }));
        });
        const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
        const reactProps = propsKey
          ? (input as unknown as Record<string, { onChange?: (event: unknown) => void } | undefined>)[propsKey]
          : undefined;
        if (typeof reactProps?.onChange === "function") {
          const onChange = reactProps.onChange;
          await act(async () => {
            onChange({ target: input });
          });
        }
      };
      const openCreate = async (): Promise<void> => {
        const registration = [...registrations]
          .reverse()
          .find((entry) => (entry.cmd as { id?: string })?.id === "lihui.workbench.new-workspace-bot");
        assert.ok(registration, "new-workspace-bot command mounted at top level");
        await act(async () => {
          (registration.handler as () => void)();
        });
      };
      try {
        await act(async () => {
          root.render(React.createElement(BothWithDeps));
        });
        // Both wrappers mounted together: the rail shows its empty state.
        assert.match(container.textContent ?? "", /还没有工作区，点击下方创建第一个 Bot/);
        const railBefore = container.querySelector("[data-workbench-rail]");
        assert.ok(railBefore, "rail section mounted");
        const snapshotsBeforeOpen = snapshotCalls;
        assert.ok(snapshotsBeforeOpen >= 1, "snapshot fetched on mount");

        // Escape closes the Cmd+K modal.
        await openCreate();
        assert.ok(container.querySelector("[data-workbench-create-modal]"), "modal opened via Cmd+K command");
        const doc = win["document"] as { dispatchEvent: (event: unknown) => void };
        const KeyboardEventCtor = win["KeyboardEvent"] as new (type: string, init?: object) => unknown;
        await act(async () => {
          doc.dispatchEvent(new KeyboardEventCtor("keydown", { key: "Escape", bubbles: true }));
        });
        assert.equal(container.querySelector("[data-workbench-create-modal]"), null, "Escape closes the modal");

        // Reopen and submit a new workspace/Bot through the modal.
        await openCreate();
        await typeInto("[data-create-workspace-name]", "Beta Space");
        assert.equal(inputOf("[data-create-workspace-id]").value, "beta-space", "modal form auto-slugs the workspace ID");
        await typeInto("[data-create-workspace-dir]", "/tmp/beta-space");
        await typeInto("[data-create-bot-name]", "Beta Bot");
        const snapshotsBeforeSubmit = snapshotCalls;
        await act(async () => {
          container.querySelector("[data-create-submit]")!.click();
        });
        assert.deepEqual(createdInput, {
          workspace: { workspaceId: "beta-space", name: "Beta Space", dir: "/tmp/beta-space" },
          bot: { botId: "beta-bot", name: "Beta Bot", workspaceId: "beta-space" },
        });
        assert.equal(container.querySelector("[data-workbench-create-modal]"), null, "modal closes on success");

        // Regression: the still-mounted sidebar refetched and shows the
        // new workspace immediately (same DOM node — no remount).
        assert.ok(snapshotCalls > snapshotsBeforeSubmit, "snapshot refetched after Cmd+K creation");
        assert.equal(
          container.querySelector("[data-workbench-rail]"),
          railBefore,
          "rail section was not remounted",
        );
        assert.match(railBefore.textContent ?? container.textContent ?? "", /Beta Space/);
      } finally {
        await act(async () => {
          root.unmount();
        });
        (win.close as (() => void) | undefined)?.();
      }
    },
  );

  it(
    "PR #9: Cmd+K Edit conventions binds the draft — Save submits the edited text (never empty)",
    { skip: !peerReady, timeout: 60_000 },
    async () => {
      const React = reactModule as unknown as {
        createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
        useState: <T>(initial: T) => [T, (next: T) => void];
        useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => void;
        act: FakeAct;
      };
      const { JSDOM } = jsdomModule as unknown as {
        JSDOM: new (html: string, options?: Record<string, unknown>) => { window: Record<string, unknown> };
      };
      const dom = new JSDOM("<!doctype html><html><body><div id=\"root6\"></div></body></html>", {
        url: "http://localhost/",
        pretendToBeVisual: true,
      });
      const win = dom.window as unknown as Record<string, unknown>;
      setDomGlobals(win);
      const { createRoot } = reactDomClientModule as unknown as {
        createRoot: (container: unknown) => { render: (node: unknown) => void; unmount: () => void };
      };
      const act = React.act;
      const saved: Array<Record<string, unknown>> = [];
      const plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
        workbenchSnapshot: async () => ({
          workspaces: [
            {
              workspace: { workspaceId: "ws-a", name: "Alpha", dir: "/tmp/alpha", defaultDevModel: null, defaultReviewModel: null, agentsMdPath: null },
              bots: [
                {
                  bot: { botId: "planner", name: "Planner", role: "", workspaceId: "ws-a", mainModel: null, reflectModel: null, sessionId: "sess-1" },
                  session: null,
                  executions: [],
                },
              ],
            },
          ],
        }),
        readLayeredConventions: async () => ({ botId: "planner", workspaceId: "ws-a", global: "", workspace: "", bot: "- old rule\n" }),
        saveLayerConventions: async (args) => {
          saved.push(args);
          return { botId: "planner", workspaceId: "ws-a", layer: args["layer"], content: args["content"], eventId: 3 };
        },
      };
      const registrations: Array<{ cmd: unknown; handler: unknown }> = [];
      const deps: WebWrapperDeps = {
        locale: "zh",
        useHeld: () => {
          React.useState(0);
          return { kind: "ready", held: { plain } };
        },
        useState: React.useState,
        useEffect: React.useEffect,
        useCommand: (cmd, handler) => {
          registrations.push({ cmd, handler });
        },
        createElement: React.createElement as WebWrapperDeps["createElement"],
      };
      const HoldWithDeps = (): unknown => WorkbenchCommandHoldWrapper(undefined, deps);
      const container = (globalThis as unknown as { document: FakeDocument }).document.getElementById("root6")!;
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(React.createElement(HoldWithDeps));
        });
        const editReg = registrations.find(
          (entry) => (entry.cmd as { id?: string })?.id === "lihui.workbench.edit-conventions",
        );
        assert.ok(editReg, "edit-conventions command mounted at top level");
        await act(async () => {
          (editReg.handler as () => void)();
        });
        const editor = () =>
          container.querySelector("[data-conventions-editor]") as unknown as { value: string } | null;
        assert.ok(editor(), "conventions editor rendered");
        assert.equal(editor()!.value, "- old rule\n", "textarea initialized from the loaded content");
        // Type into the textarea (native setter + React onChange fallback, as above).
        const textarea = editor() as unknown as { focus?: () => void; dispatchEvent: (e: unknown) => void };
        const setter = Object.getOwnPropertyDescriptor(
          (win["HTMLTextAreaElement"] as { prototype: object }).prototype,
          "value",
        )?.set;
        assert.ok(setter, "textarea value setter present");
        textarea.focus?.();
        setter.call(textarea, "- edited rule\n");
        await act(async () => {
          textarea.dispatchEvent(new (win["Event"] as new (type: string, init?: object) => unknown)("keyup", { bubbles: true }));
        });
        const propsKey = Object.keys(textarea).find((key) => key.startsWith("__reactProps$"));
        const reactProps = propsKey
          ? (textarea as unknown as Record<string, { onChange?: (event: unknown) => void } | undefined>)[propsKey]
          : undefined;
        if (typeof reactProps?.onChange === "function") {
          const onChange = reactProps.onChange;
          await act(async () => {
            onChange({ target: textarea });
          });
        }
        assert.equal(editor()!.value, "- edited rule\n", "controlled textarea shows the edit");
        await act(async () => {
          container.querySelector("[data-conventions-save]")!.click();
        });
        assert.equal(saved.length, 1);
        assert.equal(saved[0]?.["content"], "- edited rule\n", "saved exact edited text, never 0 bytes");
      } finally {
        await act(async () => {
          root.unmount();
        });
        (win.close as (() => void) | undefined)?.();
      }
    },
  );

  it(
    "PR #9: sessionId===null Bot button is clickable — click initializes via bridge and opens the session",
    { skip: !peerReady, timeout: 60_000 },
    async () => {
      const React = reactModule as unknown as {
        createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
        useState: <T>(initial: T) => [T, (next: T) => void];
        useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => void;
        act: FakeAct;
      };
      const { JSDOM } = jsdomModule as unknown as {
        JSDOM: new (html: string, options?: Record<string, unknown>) => { window: Record<string, unknown> };
      };
      const dom = new JSDOM("<!doctype html><html><body><div id=\"root7\"></div></body></html>", {
        url: "http://localhost/",
        pretendToBeVisual: true,
      });
      const win = dom.window as unknown as Record<string, unknown>;
      setDomGlobals(win);
      const { createRoot } = reactDomClientModule as unknown as {
        createRoot: (container: unknown) => { render: (node: unknown) => void; unmount: () => void };
      };
      const act = React.act;
      const ensured: Array<Record<string, unknown>> = [];
      const opened: unknown[] = [];
      let bound = false;
      const plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
        workbenchSnapshot: async () => ({
          workspaces: [
            {
              workspace: { workspaceId: "ws-a", name: "Alpha", dir: "/tmp/alpha", defaultDevModel: null, defaultReviewModel: null, agentsMdPath: null },
              bots: [
                {
                  bot: {
                    botId: "unbound",
                    name: "Unbound",
                    role: "",
                    workspaceId: "ws-a",
                    mainModel: null,
                    reflectModel: null,
                    sessionId: bound ? "sess-new" : null,
                  },
                  session: null,
                  executions: [],
                },
              ],
            },
          ],
        }),
        ensureBotSession: async (args) => {
          ensured.push(args);
          bound = true;
          return { bot: { botId: "unbound", sessionId: "sess-new" }, session: null, executions: [] };
        },
      };
      const deps: WebWrapperDeps = {
        locale: "zh",
        useHeld: () => {
          React.useState(0);
          return { kind: "ready", held: { plain } };
        },
        useState: React.useState,
        useEffect: React.useEffect,
        useLinks: () => ({
          open: (target: unknown) => {
            opened.push(target);
          },
        }),
        createElement: React.createElement as WebWrapperDeps["createElement"],
      };
      const RailWithDeps = (): unknown => WorkbenchRailSectionWrapper(undefined, deps);
      const container = (globalThis as unknown as { document: FakeDocument }).document.getElementById("root7")!;
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(React.createElement(RailWithDeps));
        });
        const button = container.querySelector("[data-ensure-session]") as unknown as
          | { disabled: boolean; title: string }
          | null;
        assert.ok(button, "unbound Bot renders a clickable ensure button");
        assert.equal(button.disabled, false, "button is NOT disabled");
        assert.match(button.title, /点击初始化会话/);
        await act(async () => {
          (button as unknown as FakeElement).click();
        });
        assert.deepEqual(ensured, [{ botId: "unbound" }], "bridge ensureBotSession called with botId");
        assert.deepEqual(opened, [{ kind: "workspace", workspace: "sess-new" }], "newly bound session opened");
        assert.equal(container.querySelector("[data-workbench-error]"), null);
      } finally {
        await act(async () => {
          root.unmount();
        });
        (win.close as (() => void) | undefined)?.();
      }
    },
  );
});
