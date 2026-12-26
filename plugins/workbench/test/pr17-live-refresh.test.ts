// PR #17 regression tests:
// §1 live refresh of botHeader/cognitionPanel in the standalone app
//    (interval updates, document.hidden skip, overlap guard, cleanup on
//    unmount/Bot change, cognitionDraft protection while editing),
// §2 .wb-md-view height cap in the static stylesheet,
// §3 "Reflection succeeded" stripping + localized events label,
// §4 stripEchoedConventionsSection + the reflection prompt rule.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { formatReflectionReason, messages } from "../messages.ts";
import type { BotHeaderView, CognitionPanelView, WorkbenchSnapshot } from "../contract.ts";
import {
  WorkbenchApp,
  formatReflectionReason as formatReflectionReasonFromAppUi,
  initialWorkbenchAppModalValues,
  type WorkbenchAppEnv,
  type WorkbenchAppProps,
} from "../app-ui.ts";
import {
  buildReflectionPrompt,
  parseReflectionOneShotOutput,
  stripEchoedConventionsSection,
} from "../server.ts";
import { descriptorElementFactory } from "../web-host.ts";
import {
  WORKBENCH_LIVE_REFRESH_INTERVAL_MS,
  WorkbenchAppWrapper,
  type WebWrapperDeps,
} from "../web-wrappers.ts";

// ---------------------------------------------------------------------------
// Descriptor walking (mirrors pr16-ui-fixes.test.ts)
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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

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
  effectiveModel: "main-model",
};

function cognitionWith(overrides: Partial<CognitionPanelView> = {}): CognitionPanelView {
  return {
    botId: "pm",
    current: "# Original",
    history: [],
    pendingChecks: [],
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
    ],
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

function twoBotSnapshot(): WorkbenchSnapshot {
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
              mainModel: "main-model",
              reflectModel: null,
              sessionId: "sess-pm",
            },
            session: null,
            executions: [],
          },
          {
            bot: {
              botId: "qa",
              name: "QA",
              role: "steward",
              workspaceId: "ws-a",
              mainModel: "main-model",
              reflectModel: null,
              sessionId: "sess-qa",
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
    snapshot: twoBotSnapshot(),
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

// ---------------------------------------------------------------------------
// §1 Fake timers + hook harness (effects keep their cleanups, like React)
// ---------------------------------------------------------------------------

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
    assert.ok(live, "expected a live (uncleared) interval");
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

function setDocumentHidden(hidden: boolean | undefined): void {
  const scope = globalThis as unknown as { document?: { hidden?: unknown } };
  if (hidden === undefined) {
    delete scope.document;
  } else {
    scope.document = { hidden };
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

interface World {
  hooks: FakeHooks;
  render: () => unknown;
  settle: () => Promise<void>;
  calls: {
    cognitionPanel: Array<Record<string, unknown>>;
    botHeader: Array<Record<string, unknown>>;
  };
  remote: { current: string; fail: boolean; deferCognition: boolean };
  releaseCognition: () => void;
}

function makeWorld(extraDeps: Partial<WebWrapperDeps> = {}): World {
  const hooks = new FakeHooks();
  const calls: World["calls"] = { cognitionPanel: [], botHeader: [] };
  const remote: World["remote"] = { current: "# Original", fail: false, deferCognition: false };
  let deferredRelease: (() => void) | null = null;

  const plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    workbenchSnapshot: async () => twoBotSnapshot(),
    readLayeredConventions: async (args) => ({
      botId: String(args["botId"]),
      workspaceId: "ws-a",
      global: "",
      workspace: "",
      bot: "",
    }),
    cognitionPanel: async (args) => {
      calls.cognitionPanel.push({ ...args });
      const panel = cognitionWith({
        botId: String(args["botId"]),
        current: String(args["botId"]) === "qa" ? "# QA cognition" : remote.current,
      });
      if (remote.fail) throw new Error("transient bridge failure");
      if (remote.deferCognition) {
        return await new Promise<CognitionPanelView>((resolve) => {
          deferredRelease = () => resolve(panel);
        });
      }
      return panel;
    },
    botHeader: async (args) => {
      calls.botHeader.push({ ...args });
      if (remote.fail) throw new Error("transient bridge failure");
      const sessionId = String(args["sessionId"]);
      return { ...HEADER, sessionId, botId: sessionId === "sess-qa" ? "qa" : "pm" };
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
    ...extraDeps,
  };

  return {
    hooks,
    calls,
    remote,
    releaseCognition: () => deferredRelease?.(),
    render: () => {
      hooks.beginRender();
      return WorkbenchAppWrapper({}, deps);
    },
    settle: async () => {
      hooks.runEffects();
      await flush();
    },
  };
}

/** Settle the initial load and land on the Memory → Cognition tab. */
async function openCognitionTab(world: World): Promise<unknown> {
  world.render();
  await world.settle();
  let tree = world.render();
  click(findByData(tree, "data-insp-tab", "memory"));
  tree = world.render();
  await world.settle();
  return world.render();
}

// ---------------------------------------------------------------------------
// §1 Live refresh interval
// ---------------------------------------------------------------------------

describe("PR #17 §1: live refresh interval", () => {
  it("defaults to 5000ms and each tick refreshes botHeader + cognitionPanel in parallel", async () => {
    assert.equal(WORKBENCH_LIVE_REFRESH_INTERVAL_MS, 5000);
    await withFakeTimers(async (timers) => {
      const world = makeWorld();
      const tree = await openCognitionTab(world);
      assert.equal(textOf(findByData(tree, "data-cognition-current")), "# Original");

      const live = timers.latestLive();
      assert.equal(live.ms, 5000, "default cadence is 5000ms");

      const cogBase = world.calls.cognitionPanel.length;
      const headerBase = world.calls.botHeader.length;
      world.remote.current = "# Reflected remotely";
      live.cb();
      await flush();

      assert.equal(world.calls.cognitionPanel.length, cogBase + 1, "tick refetched cognitionPanel");
      assert.deepEqual(world.calls.cognitionPanel[world.calls.cognitionPanel.length - 1], {
        botId: "pm",
      });
      assert.equal(world.calls.botHeader.length, headerBase + 1, "tick refetched botHeader");
      assert.deepEqual(world.calls.botHeader[world.calls.botHeader.length - 1], {
        sessionId: "sess-pm",
      });

      const after = world.render();
      assert.equal(
        textOf(findByData(after, "data-cognition-current")),
        "# Reflected remotely",
        "refreshed cognition renders without a reload",
      );
    });
  });

  it("honours an injected liveRefreshIntervalMs", async () => {
    await withFakeTimers(async (timers) => {
      const world = makeWorld({ liveRefreshIntervalMs: 250 });
      await openCognitionTab(world);
      assert.equal(timers.latestLive().ms, 250);
    });
  });

  it("skips ticks while document.hidden and resumes when visible", async () => {
    await withFakeTimers(async (timers) => {
      const world = makeWorld();
      await openCognitionTab(world);
      const live = timers.latestLive();

      const cogBase = world.calls.cognitionPanel.length;
      const headerBase = world.calls.botHeader.length;
      try {
        setDocumentHidden(true);
        live.cb();
        await flush();
        assert.equal(world.calls.cognitionPanel.length, cogBase, "hidden tick skips cognitionPanel");
        assert.equal(world.calls.botHeader.length, headerBase, "hidden tick skips botHeader");

        setDocumentHidden(false);
        live.cb();
        await flush();
        assert.equal(world.calls.cognitionPanel.length, cogBase + 1, "visible tick resumes");
      } finally {
        setDocumentHidden(undefined);
      }
    });
  });

  it("prevents overlapping ticks while a refresh is in flight", async () => {
    await withFakeTimers(async (timers) => {
      const world = makeWorld();
      await openCognitionTab(world);
      const live = timers.latestLive();

      world.remote.deferCognition = true;
      const cogBase = world.calls.cognitionPanel.length;
      live.cb();
      live.cb();
      live.cb();
      await flush();
      assert.equal(
        world.calls.cognitionPanel.length,
        cogBase + 1,
        "concurrent ticks coalesce into one in-flight refresh",
      );

      world.releaseCognition();
      await flush();
      world.remote.deferCognition = false;
      live.cb();
      await flush();
      assert.equal(world.calls.cognitionPanel.length, cogBase + 2, "next tick runs after completion");
    });
  });

  it("swallows transient tick errors without clearing existing state", async () => {
    await withFakeTimers(async (timers) => {
      const world = makeWorld();
      const tree = await openCognitionTab(world);
      assert.equal(textOf(findByData(tree, "data-cognition-current")), "# Original");
      const live = timers.latestLive();

      world.remote.fail = true;
      live.cb();
      await flush();
      const after = world.render();
      assert.equal(
        textOf(findByData(after, "data-cognition-current")),
        "# Original",
        "failed tick keeps the previous cognition on screen",
      );
      assert.equal(findByData(after, "data-workbench-error"), null, "transient failure is not surfaced");
    });
  });

  it("cleans up the interval on unmount (later ticks are inert)", async () => {
    await withFakeTimers(async (timers) => {
      const world = makeWorld();
      await openCognitionTab(world);
      const live = timers.latestLive();

      world.hooks.unmount();
      assert.equal(live.cleared, true, "unmount clears the interval");

      const cogBase = world.calls.cognitionPanel.length;
      live.cb();
      await flush();
      assert.equal(world.calls.cognitionPanel.length, cogBase, "post-unmount tick does nothing");
    });
  });

  it("cleans up and re-arms the interval when the active Bot changes", async () => {
    await withFakeTimers(async (timers) => {
      const world = makeWorld();
      await openCognitionTab(world);
      const pmLive = timers.latestLive();

      let tree = world.render();
      click(findByData(tree, "data-bot-row", "qa"));
      tree = world.render();
      await world.settle();

      assert.equal(pmLive.cleared, true, "Bot change clears the previous Bot's interval");
      const qaLive = timers.latestLive();
      assert.notEqual(qaLive.handle, pmLive.handle, "a fresh interval is armed for the new Bot");

      const cogCallsBefore = world.calls.cognitionPanel.length;
      qaLive.cb();
      await flush();
      assert.equal(world.calls.cognitionPanel.length, cogCallsBefore + 1, "new interval ticks");
      assert.deepEqual(world.calls.cognitionPanel[world.calls.cognitionPanel.length - 1], {
        botId: "qa",
      });
      assert.deepEqual(world.calls.botHeader[world.calls.botHeader.length - 1], {
        sessionId: "sess-qa",
      });
    });
  });

  it("does NOT clobber cognitionDraft while editingCognition === true", async () => {
    await withFakeTimers(async (timers) => {
      const world = makeWorld();
      let tree = await openCognitionTab(world);
      const live = timers.latestLive();

      // Open the editor but do not type yet: the textarea falls back to
      // cognition.current. A live tick must pin that text, not swap it.
      click(findByData(tree, "data-act-edit-cognition"));
      tree = world.render();
      const editor = findByData(tree, "data-cognition-editor");
      assert.ok(editor, "editor open");
      assert.equal(editor.props["value"], "# Original");

      world.remote.current = "# Reflected remotely";
      live.cb();
      await flush();
      tree = world.render();
      assert.equal(
        findByData(tree, "data-cognition-editor")?.props["value"],
        "# Original",
        "tick does not overwrite the on-screen editor text",
      );

      // Now type into the editor (draft becomes non-null), tick again
      // with yet another remote version: the typed draft still wins.
      const typed = "# Original\n- my in-progress edit";
      const onChange = findByData(tree, "data-cognition-editor")?.props["onChange"];
      assert.equal(typeof onChange, "function");
      (onChange as (e: { target: { value: string } }) => void)({ target: { value: typed } });
      tree = world.render();
      assert.equal(findByData(tree, "data-cognition-editor")?.props["value"], typed);

      world.remote.current = "# Another remote version";
      live.cb();
      await flush();
      tree = world.render();
      assert.equal(
        findByData(tree, "data-cognition-editor")?.props["value"],
        typed,
        "tick never overwrites the typed cognitionDraft",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// §2 Static CSS cap
// ---------------------------------------------------------------------------

describe("PR #17 §2: .wb-md-view height cap", () => {
  it("static stylesheet caps .wb-app .wb-md-view at 360px with border-box", () => {
    const pluginDir = join(dirname(fileURLToPath(import.meta.url)), "..");
    const css = readFileSync(join(pluginDir, "workbench-app.css"), "utf8");
    const rule = css.match(/\.wb-app \.wb-md-view\{([^}]*)\}/);
    assert.ok(rule, ".wb-app .wb-md-view rule present");
    assert.match(rule[1]!, /max-height:\s*360px/, "max-height: 360px caps long cognition.md");
    assert.match(rule[1]!, /box-sizing:\s*border-box/, "border-box keeps padding inside the cap");
    assert.match(rule[1]!, /overflow:\s*auto/, "long content scrolls inside the capped view");
  });
});

// ---------------------------------------------------------------------------
// §3 Reflection reason stripping + events label
// ---------------------------------------------------------------------------

describe("PR #17 §3: formatReflectionReason strips Reflection succeeded", () => {
  it("ok/succeeded + Reflection succeeded (any case) yields null in zh and en", () => {
    for (const m of [messages.zh, messages.en]) {
      assert.equal(formatReflectionReason("ok", "Reflection succeeded", m), null);
      assert.equal(formatReflectionReason("ok", "reflection succeeded", m), null);
      assert.equal(formatReflectionReason("ok", "  Reflection succeeded  ", m), null);
      assert.equal(formatReflectionReason("succeeded", "Reflection succeeded", m), null);
      assert.equal(formatReflectionReasonFromAppUi("ok", "Reflection succeeded", m), null);
    }
    // Untouched cases keep their existing contract.
    assert.equal(formatReflectionReason("failed", "model exploded", messages.en), "model exploded");
    assert.equal(formatReflectionReason("running", "Reflection in progress", messages.en), null);
  });

  it("rendered reflection state is clean 整理成功 / Succeeded with no suffix", () => {
    const zhTree = WorkbenchApp(baseProps({ locale: "zh" }), baseEnv({ locale: "zh" }));
    assert.equal(textOf(findByData(zhTree, "data-reflection-state")), "整理成功");
    const enTree = WorkbenchApp(baseProps({ locale: "en" }), baseEnv({ locale: "en" }));
    assert.equal(textOf(findByData(enTree, "data-reflection-state")), "Succeeded");
    assert.ok(!textOf(zhTree).includes("Reflection succeeded"));
    assert.ok(!textOf(enTree).includes("Reflection succeeded"));
  });
});

describe("PR #17 §3: localized events label in the episode timeline", () => {
  it("catalog carries eventsLabel in both locales", () => {
    assert.equal(messages.zh.eventsLabel, "事件");
    assert.equal(messages.en.eventsLabel, "events");
  });

  it("timeline meta row renders 事件 (zh) / events (en) before the event range", () => {
    const zhText = textOf(WorkbenchApp(baseProps({ locale: "zh" }), baseEnv({ locale: "zh" })));
    assert.ok(zhText.includes("事件 1-3"), "zh meta uses 事件Label");
    assert.ok(!zhText.includes("events 1-3"), "zh meta never leaks the English label");

    const enText = textOf(WorkbenchApp(baseProps({ locale: "en" }), baseEnv({ locale: "en" })));
    assert.ok(enText.includes("events 1-3"), "en meta uses eventsLabel");
  });
});

// ---------------------------------------------------------------------------
// §4 stripEchoedConventionsSection + prompt rule
// ---------------------------------------------------------------------------

const ECHO_HEADING = "## Conventions (read-only reference — never modify)";

describe("PR #17 §4: stripEchoedConventionsSection", () => {
  it("strips an echoed section appended at the end, preserving # Cognition content", () => {
    const md = `# Cognition\n- ship it [#e1]\n- prefers terse replies [#e2]\n\n${ECHO_HEADING}\n- be terse\n- never force-push\n`;
    assert.equal(
      stripEchoedConventionsSection(md),
      "# Cognition\n- ship it [#e1]\n- prefers terse replies [#e2]",
    );
  });

  it("strips an echoed section in the middle, preserving genuine content after it", () => {
    const md = [
      "# Cognition",
      "- fact one [#e1]",
      "",
      ECHO_HEADING,
      "echoed convention body",
      "",
      "## Observations",
      "- fact two [#e2]",
      "",
    ].join("\n");
    assert.equal(
      stripEchoedConventionsSection(md),
      "# Cognition\n- fact one [#e1]\n\n## Observations\n- fact two [#e2]",
    );
  });

  it("removes echoed subsections (###) belonging to the echoed block", () => {
    const md = `# Cognition\n- fact [#e1]\n\n${ECHO_HEADING}\n### Bot conventions\n- rule\n`;
    assert.equal(stripEchoedConventionsSection(md), "# Cognition\n- fact [#e1]");
  });

  it("leaves markdown without an echoed read-only section byte-identical", () => {
    const plain = "# Cognition\n- fact [#e1]\n\n## Notes\n- keep me\n";
    assert.equal(stripEchoedConventionsSection(plain), plain);
    // A user heading named Conventions (no read-only marker) is genuine
    // content and must survive untouched.
    const userOwned = "# Cognition\n- fact [#e1]\n\n## Conventions\n- my own note\n";
    assert.equal(stripEchoedConventionsSection(userOwned), userOwned);
  });

  it("parseReflectionOneShotOutput applies the sanitizer to parsed cognition", () => {
    const reply = JSON.stringify({
      cognition: `# Cognition\n- fact [#e1]\n\n${ECHO_HEADING}\n- echoed rule\n`,
      pendingChecks: [],
      episodes: [],
    });
    const parsed = parseReflectionOneShotOutput(reply);
    assert.equal(parsed.cognition, "# Cognition\n- fact [#e1]");
  });

  it("reflection prompt forbids echoing the read-only Conventions block into cognitionMarkdown", () => {
    const prompt = buildReflectionPrompt({
      botId: "pm",
      workspaceId: "ws-a",
      conventions: "- be terse",
      currentCognition: "# Cognition\n- fact",
      events: [],
      bookmarks: [],
      episodes: [],
      lastEventId: 0,
      lastEpisodeId: 0,
      cognitionTokenBudget: 1000,
    });
    assert.match(prompt, /Do NOT copy or repeat the read-only `## Conventions` reference block/);
    assert.ok(prompt.includes("cognitionMarkdown"), "prompt names the cognitionMarkdown field");
    assert.ok(prompt.includes("only `# Cognition`"), "cognitionMarkdown holds only # Cognition content");
    assert.ok(prompt.includes("never conventions"), "conventions never enter cognitionMarkdown");
  });
});
