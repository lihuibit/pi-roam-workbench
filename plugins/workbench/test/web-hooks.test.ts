import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRequire } from "node:module";
import { piRoamPeer } from "../contract.ts";
import {
  BotSessionHeaderWrapper,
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
        readConventions: async (args) => {
          calls.push({ method: "readConventions", args });
          return { botId: "planner", content: "- rule" };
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
        saveConventions: async (args) => {
          calls.push({ method: "saveConventions", args });
          saveAttempts += 1;
          if (saveAttempts === 1) throw new Error("disk full (test)");
          return { botId: "planner", content: args.content, eventId: 9 };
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
        assert.ok(calls.some((call) => call.method === "readConventions"));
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
});
