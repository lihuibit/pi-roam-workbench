// PR #9 hotfix regressions (Roam QA on Pi Roam 1.10.0 `--pi e2e` +
// real browser):
//  1. `PartSelf` release lifecycle: a Served instance's chord handles
//     are released on unmount; the shared server must never cache
//     them across instances — instance #2's RPCs (create/ensure/
//     delegate/reconcile) succeed with zero "released" errors.
//  2. `createWorkspaceBot` rollback on `ensureBotSession` failure
//     (no leftover rows, same-id retry succeeds) + a `sessionId ===
//     null` Bot stays clickable and initializes via the UI bridge.
//  3. `WorkbenchCommandHoldWrapper` conventions editor: the draft is
//     bound state, Save submits the edited text (never "").
//  4. Locale: every UI surface renders in ONE locale (en → zero CJK,
//     zh → Chinese), detected or explicit.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { WorkbenchUiContract, type WorkbenchSnapshot } from "../contract.ts";
import { messages, resolveWorkbenchLocale } from "../messages.ts";
import {
  WorkbenchServer,
  createDefaultServerFacet,
  sessionHostForPartSelf,
} from "../server.ts";
import {
  BotSessionHeader,
  CognitionPanel,
  ConventionsPanel,
  CreateWorkspaceBotModal,
  WorkbenchRailSection,
  botHeaderModel,
  validateCreateWorkspaceBotForm,
  type UiEnv,
} from "../ui.ts";
import { descriptorElementFactory, type ElementFactory } from "../web-host.ts";
import {
  WorkbenchCommandHoldWrapper,
  WorkbenchRailSectionWrapper,
  subscribeWorkbenchRefresh,
  type WebWrapperDeps,
} from "../web-wrappers.ts";
import { FakeFacetHost, createTempWorkbench } from "./helpers.ts";
import { piRoamServerPeer, piRoamSessionsPeer } from "../piroam-host.ts";
import type { PartSelf, SessionControl, SessionHost } from "../host.ts";

const RELEASED = "pi.things.things: released";

// ---------------------------------------------------------------------------
// Fakes: a release-throwing per-instance session host + PartSelf
// ---------------------------------------------------------------------------

interface ReleaseHost {
  host: SessionHost;
  released: boolean;
  makeWorkspaceNames: string[];
  controls: Map<string, { sends: string[]; control: SessionControl }>;
  controlFor(sessionId: string): SessionControl;
  release(): void;
}

/** A SessionHost bound to one fake instance: every operation throws once released. */
function makeReleaseHost(label: string): ReleaseHost {
  const controls = new Map<string, { sends: string[]; control: SessionControl }>();
  const state: ReleaseHost = {
    host: undefined as unknown as SessionHost,
    released: false,
    makeWorkspaceNames: [],
    controls,
    controlFor: (sessionId: string) => controlFor(sessionId),
    release() {
      state.released = true;
    },
  };
  const guard = (): void => {
    if (state.released) throw new Error(RELEASED);
  };
  let counter = 0;
  const controlFor = (sessionId: string): SessionControl => {
    let entry = controls.get(sessionId);
    if (!entry) {
      const sends: string[] = [];
      let lastAuthor: unknown = { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" };
      let answerText: string | null = null;
      const control: SessionControl = {
        async send(input) {
          guard();
          sends.push(input.requestId);
          lastAuthor = input.author;
          return null;
        },
        async answer() {
          guard();
          if (answerText === null) return { state: "working", answers: [] };
          return {
            state: "idle",
            answers: [{ text: answerText, at: Date.now(), author: lastAuthor as never }],
          };
        },
        async stop() {
          guard();
          return { stopped: false };
        },
      };
      entry = {
        sends,
        control,
        // scripting hook used by tests via the map value below
        ...({ setAnswer: (text: string) => (answerText = text) } as object),
      } as { sends: string[]; control: SessionControl };
      controls.set(sessionId, entry);
    }
    return entry.control;
  };
  state.host = {
    async makeWorkspace(input) {
      guard();
      counter += 1;
      state.makeWorkspaceNames.push(input.name);
      return { sessionId: `${label}-sess-${counter}` };
    },
    sessionControl(sessionId) {
      return controlFor(sessionId);
    },
    sessionAgent() {
      guard();
      return {
        async setCompaction() {
          guard();
        },
      };
    },
    primaryConversationKey() {
      guard();
      return "root-main";
    },
    isAlive() {
      return !state.released;
    },
  };
  return state;
}

function setControlAnswer(host: ReleaseHost, sessionId: string, text: string): void {
  host.controlFor(sessionId);
  const entry = host.controls.get(sessionId) as unknown as { setAnswer: (t: string) => void };
  entry.setAnswer(text);
}

/** A minimal PartSelf-shaped fake carrying its instance host for the facet injection seam. */
function fakeInstanceSelf(host: ReleaseHost): PartSelf & { __host: SessionHost } {
  return {
    __host: host.host,
    registry() {
      if (host.released) throw new Error(RELEASED);
      return { value: undefined };
    },
    get() {
      if (host.released) throw new Error(RELEASED);
      return {} as never;
    },
    contribute() {},
  } as PartSelf & { __host: SessionHost };
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// 1. PartSelf release lifecycle
// ---------------------------------------------------------------------------

describe("PR #9: PartSelf release lifecycle (no cross-instance handle caching)", () => {
  it("facet: instance #1 release does not poison instance #2 create/ensure", async () => {
    const dataDir = tempDir("pi-workbench-pr9-facet-");
    const projectDir = tempDir("pi-workbench-pr9-proj-");
    const host1 = makeReleaseHost("one");
    const host2 = makeReleaseHost("two");
    const facet = createDefaultServerFacet({
      dataDir,
      delegationReconcileIntervalMs: 0,
      sessionHostForSelf: (self) => (self as { __host?: SessionHost } | undefined)?.__host,
    });
    const facetHost = new FakeFacetHost();
    facet.setup(facetHost, { contribute: () => {} } as never);
    const uiFactory = facetHost.factoryFor(WorkbenchUiContract);
    try {
      const impl1 = uiFactory({}, {}, fakeInstanceSelf(host1)) as Record<
        string,
        (args: Record<string, unknown>, ctx: object) => Promise<unknown>
      >;
      const created1 = (await impl1["createWorkspaceBot"]!(
        {
          input: {
            workspace: { workspaceId: "ws-a", name: "A", dir: projectDir },
            bot: { botId: "bot-one", name: "One", workspaceId: "ws-a" },
          },
        },
        {},
      )) as { bot: { sessionId: string | null } };
      assert.ok(created1.bot.sessionId?.startsWith("one-"), "instance #1 made the session");

      // Instance #1 unmounts: chord releases every handle from its PartSelf.
      host1.release();
      await assert.rejects(
        () => host1.host.makeWorkspace({ name: "direct", model: null, location: projectDir, shared: false }),
        /released/,
        "release modeled: instance #1's handles throw pi.things.things: released",
      );
      await assert.rejects(
        () =>
          impl1["createWorkspaceBot"]!(
            {
              input: {
                workspace: { workspaceId: "ws-a", name: "A", dir: projectDir },
                bot: { botId: "bot-ghost", name: "Ghost", workspaceId: "ws-a" },
              },
            },
            {},
          ),
        /released|No session host configured/,
        "the released instance's host is skipped/probed dead, never silently reused",
      );

      const impl2 = uiFactory({}, {}, fakeInstanceSelf(host2)) as Record<
        string,
        (args: Record<string, unknown>, ctx: object) => Promise<unknown>
      >;
      const created2 = (await impl2["createWorkspaceBot"]!(
        {
          input: {
            workspace: { workspaceId: "ws-b", name: "B", dir: projectDir },
            bot: { botId: "bot-two", name: "Two", workspaceId: "ws-b" },
          },
        },
        {},
      )) as { bot: { sessionId: string | null } };
      assert.ok(created2.bot.sessionId?.startsWith("two-"), "instance #2 uses its OWN handles");
      const ensured = (await impl2["ensureBotSession"]!({ botId: "bot-two" }, {})) as {
        bot: { sessionId: string | null };
      };
      assert.equal(ensured.bot.sessionId, created2.bot.sessionId);
      const snapshot = (await impl2["workbenchSnapshot"]!({}, {})) as WorkbenchSnapshot;
      const botIds = snapshot.workspaces.flatMap((g) => g.bots.map((b) => b.bot.botId)).sort();
      assert.deepEqual(botIds, ["bot-one", "bot-two"], "ghost bot from the released call was rolled back");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("server: delegation + reconciliation after release use the alive instance's host", async () => {
    const dataDir = tempDir("pi-workbench-pr9-deleg-");
    const projectDir = tempDir("pi-workbench-pr9-proj-");
    const host1 = makeReleaseHost("one");
    const host2 = makeReleaseHost("two");
    const server = new WorkbenchServer({ dataDir, delegationReconcileIntervalMs: 0 });
    try {
      server.registerSessionHost(host1.host);
      server.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: projectDir });
      server.store.registerBot({ botId: "bot-one", name: "One", workspaceId: "ws-a", mainModel: "acme/main" });
      const bot1 = await server.ensureBotSession("bot-one");
      assert.ok(bot1.sessionId);
      const delegation = await server.delegateToAgent(bot1.sessionId!, { role: "dev", brief: "do the thing" });
      assert.equal(delegation.status, "running");
      assert.ok(delegation.execSession);

      host1.release();
      server.registerSessionHost(host2.host);

      // New Bot + session entirely through instance #2's host.
      const created2 = await server.createWorkspaceBot({
        workspace: { workspaceId: "ws-b", name: "B", dir: projectDir },
        bot: { botId: "bot-two", name: "Two", workspaceId: "ws-b" },
      });
      assert.ok(created2.bot.sessionId?.startsWith("two-"));

      // Finish the delegation: host #2's control answers; the
      // reconciler (background, no per-call host) must resolve host
      // #2 — pruned host #1 would throw "released" on every step.
      setControlAnswer(host2, delegation.execSession!, "all done");
      setControlAnswer(host2, bot1.sessionId!, "idle bot");
      const sweep = await server.reconcileDelegations();
      assert.ok(
        sweep.outcomes.every((o) => o.error === null || !o.error.includes("released")),
        `zero released errors in sweep: ${JSON.stringify(sweep.outcomes)}`,
      );
      const check = await server.checkDelegation(bot1.sessionId!, { execId: delegation.execId });
      assert.equal(check.delegation?.status, "done");
      assert.equal(check.delegation?.delivered, true);
      assert.equal(check.delegation?.error, null);
      // The brief went out through host #1's EXEC control (before
      // release); delivery went to host #2's Bot-session control —
      // host #1's Bot control never received anything after release.
      assert.deepEqual(host1.controls.get(delegation.execSession!)?.sends ?? [], [delegation.execId]);
      assert.deepEqual(host1.controls.get(bot1.sessionId!)?.sends ?? [], []);
      assert.ok(
        (host2.controls.get(bot1.sessionId!)?.sends ?? []).includes(`result:${delegation.execId}`),
        "summary delivered via the alive host",
      );
    } finally {
      server.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it(
    "peer: sessionHostForPartSelf hosts are per-instance (release of #1 leaves #2)",
    { skip: piRoamServerPeer === null || piRoamSessionsPeer === null, timeout: 30_000 },
    async () => {
      const makeSelf = (label: string) => {
        const state = { released: false, value: undefined as unknown };
        const things = {
          pi: async () => {
            if (state.released) throw new Error(RELEASED);
            return `pi-${label}`;
          },
          makeWorkspace: async () => {
            if (state.released) throw new Error(RELEASED);
            return { workspace: `sess-${label}` };
          },
        };
        const self = {
          registry: () => ({
            get value() {
              if (state.released) throw new Error(RELEASED);
              return state.value;
            },
          }),
          get: (type: unknown) => {
            if (state.released) throw new Error(RELEASED);
            if (type === piRoamServerPeer!.Things) return things;
            return { thing: { value: `machine-${label}` } };
          },
          contribute: () => undefined,
        };
        const runtime = {
          host: {
            root: async (fn: (root: unknown) => Promise<unknown>) =>
              fn({
                get: async () => {
                  if (state.released) throw new Error(RELEASED);
                  return { thing: { value: `machine-${label}` } };
                },
              }),
          },
        };
        return { self: self as never, state, runtime };
      };
      const a = makeSelf("a");
      const hostA = sessionHostForPartSelf(a.self);
      assert.ok(hostA);
      const madeA = await hostA!.makeWorkspace({ name: "A", model: null, location: "/tmp", shared: false });
      assert.equal(madeA.sessionId, "sess-a");
      assert.equal(hostA!.isAlive?.(), true);

      a.state.released = true;
      assert.equal(hostA!.isAlive?.(), false, "released instance's host reports dead");
      await assert.rejects(
        () => hostA!.makeWorkspace({ name: "A2", model: null, location: "/tmp", shared: false }),
        /released/,
      );

      const b = makeSelf("b");
      const hostB = sessionHostForPartSelf(b.self);
      const madeB = await hostB!.makeWorkspace({ name: "B", model: null, location: "/tmp", shared: false });
      assert.equal(madeB.sessionId, "sess-b", "instance #2's fresh host works after #1 released");
    },
  );
});

// ---------------------------------------------------------------------------
// 2. createWorkspaceBot rollback + ensureBotSession retry
// ---------------------------------------------------------------------------

describe("PR #9: createWorkspaceBot rollback and sessionId===null retry", () => {
  it("rolls back the new Bot + workspace rows on ensure failure; same-id retry succeeds", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.fakeHost.makeWorkspaceError = new Error("host boom (test)");
      const input = {
        workspace: { workspaceId: "ws-new", name: "New", dir: tmp.projectDir },
        bot: { botId: "bot-new", name: "New Bot", workspaceId: "ws-new" },
      };
      await assert.rejects(() => tmp.server.createWorkspaceBot(input), /host boom/);
      assert.equal(tmp.server.store.getBot("bot-new"), undefined, "Bot row rolled back");
      assert.equal(tmp.server.store.getWorkspace("ws-new"), undefined, "workspace row rolled back");

      tmp.fakeHost.makeWorkspaceError = null;
      const retried = await tmp.server.createWorkspaceBot(input);
      assert.ok(retried.bot.sessionId, "same-id retry succeeds instead of 'Bot already registered'");

      // Failure inside a PRE-EXISTING workspace: workspace stays, Bot goes.
      tmp.fakeHost.makeWorkspaceError = new Error("host boom again");
      await assert.rejects(
        () =>
          tmp.server.createWorkspaceBot({
            workspace: { workspaceId: "ws-a", name: "A", dir: tmp.projectDir },
            bot: { botId: "bot-x", name: "X", workspaceId: "ws-a" },
          }),
        /host boom again/,
      );
      assert.equal(tmp.server.store.getBot("bot-x"), undefined);
      assert.ok(tmp.server.store.getWorkspace("ws-a"), "pre-existing workspace untouched");

      // A duplicate create never deletes the pre-existing Bot.
      tmp.fakeHost.makeWorkspaceError = null;
      await assert.rejects(() => tmp.server.createWorkspaceBot(input), /already registered/i);
      assert.ok(tmp.server.store.getBot("bot-new"), "pre-existing Bot survives the failed re-create");
    } finally {
      tmp.cleanup();
    }
  });

  it("UI bridge ensureBotSession binds a sessionId===null Bot (idempotent)", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.server.store.registerBot({ botId: "retry-me", name: "Retry", workspaceId: "ws-a" });
      assert.equal(tmp.server.store.getBot("retry-me")?.sessionId, null);
      const callsBefore = tmp.fakeHost.makeWorkspaceCalls.length;
      const { workbenchUiImplementation } = await import("../server.ts");
      const ui = workbenchUiImplementation(tmp.server);
      const view = (await ui.ensureBotSession({ botId: "retry-me" }, {})) as {
        bot: { botId: string; sessionId: string | null };
      };
      assert.ok(view.bot.sessionId, "session bound by the retry");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, callsBefore + 1);
      const again = (await ui.ensureBotSession({ botId: "retry-me" }, {})) as { bot: { sessionId: string | null } };
      assert.equal(again.bot.sessionId, view.bot.sessionId, "second retry reuses the bound session");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, callsBefore + 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("presentational: sessionId===null Bot is clickable (never disabled) in en + zh", () => {
    const snapshot: WorkbenchSnapshot = {
      workspaces: [
        {
          workspace: { workspaceId: "ws-a", name: "Alpha", dir: "/tmp/a", defaultDevModel: null, defaultReviewModel: null, agentsMdPath: null },
          agentSessions: [], bots: [
            {
              bot: { botId: "unbound", name: "Unbound", role: "", workspaceId: "ws-a", mainModel: null, reflectModel: null, sessionId: null },
              session: null,
              executions: [],
            },
          ],
        },
      ],
    };
    for (const [locale, title] of [
      ["en", "Click to initialize session"],
      ["zh", "点击初始化会话"],
    ] as const) {
      const ensured: string[] = [];
      const tree = WorkbenchRailSection(
        { snapshot },
        envOf({ locale, onEnsureBotSession: (botId) => void ensured.push(botId) }),
      );
      const button = findByProp(tree, "data-ensure-session")[0];
      assert.ok(button, `${locale}: unbound Bot renders an ensure-session button`);
      assert.notEqual(button.props["disabled"], true, `${locale}: button is NOT disabled`);
      assert.equal(button.props["title"], title);
      assert.equal(button.props["data-ensure-session"], "unbound");
      (button.props["onClick"] as () => void)();
      assert.deepEqual(ensured, ["unbound"], `${locale}: click fires onEnsureBotSession(botId)`);
    }
  });
});

// ---------------------------------------------------------------------------
// Descriptor-tree helpers (shared by presentational + wrapper tests)
// ---------------------------------------------------------------------------

interface Descriptor {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
}

function isDescriptor(value: unknown): value is Descriptor {
  return value !== null && typeof value === "object" && "type" in value && "props" in value && "children" in value;
}

function walk(node: unknown, out: Descriptor[] = []): Descriptor[] {
  if (Array.isArray(node)) for (const c of node) walk(c, out);
  else if (isDescriptor(node)) {
    out.push(node);
    for (const c of node.children) walk(c, out);
  }
  return out;
}

function findByProp(node: unknown, key: string): Descriptor[] {
  return walk(node).filter((e) => key in e.props);
}

function textOf(node: unknown): string {
  const parts: string[] = [];
  const visit = (v: unknown): void => {
    if (typeof v === "string") parts.push(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (isDescriptor(v)) v.children.forEach(visit);
  };
  visit(node);
  return parts.join(" ");
}

/** All human-visible strings: text children + title/placeholder/aria-label props. */
function visibleStrings(node: unknown): string[] {
  const out: string[] = [];
  for (const d of walk(node)) {
    for (const key of ["title", "placeholder", "aria-label"]) {
      const v = d.props[key];
      if (typeof v === "string") out.push(v);
    }
  }
  out.push(...textOf(node).split(" ").filter(Boolean));
  return out;
}

function envOf(overrides: Partial<UiEnv> = {}): UiEnv {
  return { h: descriptorElementFactory satisfies ElementFactory, ...overrides };
}

// ---------------------------------------------------------------------------
// Fake-hooks harness for the wrappers (no React needed)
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

function wrapperDeps(hooks: FakeHooks, plain: Record<string, (args: Record<string, unknown>) => Promise<unknown>>, extra: Partial<WebWrapperDeps> = {}): WebWrapperDeps {
  return {
    useHeld: () => ({ kind: "ready", held: { plain } }),
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useCommand: () => undefined,
    useLinks: () => undefined,
    createElement: descriptorElementFactory,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 2 (continued). Wrapper-level retry click
// ---------------------------------------------------------------------------

describe("PR #9: rail wrapper unbound-Bot click initializes + opens (or shows error)", () => {
  const snapshotWith = (sessionId: string | null): WorkbenchSnapshot => ({
    workspaces: [
      {
        workspace: { workspaceId: "ws-a", name: "Alpha", dir: "/tmp/a", defaultDevModel: null, defaultReviewModel: null, agentsMdPath: null },
        agentSessions: [], bots: [
          {
            bot: { botId: "unbound", name: "Unbound", role: "", workspaceId: "ws-a", mainModel: null, reflectModel: null, sessionId },
            session: null,
            executions: [],
          },
        ],
      },
    ],
  });

  it("click → ensureBotSession bridge → refresh notified → links.open(new session)", async () => {
    const hooks = new FakeHooks();
    const ensureCalls: Array<Record<string, unknown>> = [];
    const opened: unknown[] = [];
    let heard = 0;
    const unsubscribe = subscribeWorkbenchRefresh(() => {
      heard += 1;
    });
    const plain = {
      workbenchSnapshot: async () => snapshotWith(null),
      ensureBotSession: async (args: Record<string, unknown>) => {
        ensureCalls.push(args);
        return { bot: { botId: "unbound", sessionId: "sess-new" }, session: null, executions: [] };
      },
    };
    const deps = wrapperDeps(hooks, plain, {
      locale: "zh",
      useLinks: () => ({
        open: (target: unknown) => {
          opened.push(target);
        },
      }),
    });
    try {
      hooks.beginRender();
      let tree = WorkbenchRailSectionWrapper(undefined, deps);
      hooks.runEffects();
      await flush();
      hooks.beginRender();
      tree = WorkbenchRailSectionWrapper(undefined, deps);
      const button = findByProp(tree, "data-ensure-session")[0];
      assert.ok(button, "unbound Bot button rendered");
      assert.notEqual(button.props["disabled"], true);
      (button.props["onClick"] as () => void)();
      await flush();
      assert.deepEqual(ensureCalls, [{ botId: "unbound" }]);
      assert.ok(heard >= 1, "notifyWorkbenchRefresh fired");
      assert.deepEqual(opened, [{ kind: "workspace", workspace: "sess-new" }]);
    } finally {
      unsubscribe();
    }
  });

  it("click with failing bridge → readable error in [data-workbench-error]", async () => {
    const hooks = new FakeHooks();
    const plain = {
      workbenchSnapshot: async () => snapshotWith(null),
      ensureBotSession: async () => {
        throw new Error("host boom (test)");
      },
    };
    const deps = wrapperDeps(hooks, plain, { locale: "zh" });
    hooks.beginRender();
    WorkbenchRailSectionWrapper(undefined, deps);
    hooks.runEffects();
    await flush();
    hooks.beginRender();
    const tree = WorkbenchRailSectionWrapper(undefined, deps);
    const button = findByProp(tree, "data-ensure-session")[0];
    assert.ok(button);
    (button.props["onClick"] as () => void)();
    await flush();
    hooks.beginRender();
    const after = WorkbenchRailSectionWrapper(undefined, deps);
    const errors = findByProp(after, "data-workbench-error");
    assert.equal(errors.length, 1);
    assert.match(textOf(errors[0]), /初始化 Bot 会话失败/, "localized readable error");
    assert.match(textOf(errors[0]), /host boom/);
  });
});

// ---------------------------------------------------------------------------
// 3. CommandHold conventions draft binding
// ---------------------------------------------------------------------------

describe("PR #9: WorkbenchCommandHoldWrapper conventions save submits the edited draft", () => {
  it("load → edit textarea → Save calls saveLayerConventions with the exact edited text", async () => {
    const hooks = new FakeHooks();
    const saved: Array<Record<string, unknown>> = [];
    const registrations: Array<{ cmd: unknown; handler: unknown }> = [];
    const snapshot: WorkbenchSnapshot = {
      workspaces: [
        {
          workspace: { workspaceId: "ws-a", name: "Alpha", dir: "/tmp/a", defaultDevModel: null, defaultReviewModel: null, agentsMdPath: null },
          agentSessions: [], bots: [
            {
              bot: { botId: "planner", name: "Planner", role: "", workspaceId: "ws-a", mainModel: null, reflectModel: null, sessionId: "sess-1" },
              session: null,
              executions: [],
            },
          ],
        },
      ],
    };
    const plain = {
      workbenchSnapshot: async () => snapshot,
      readLayeredConventions: async () => ({
        botId: "planner",
        workspaceId: "ws-a",
        global: "",
        workspace: "",
        bot: "- old rule\n",
      }),
      saveLayerConventions: async (args: Record<string, unknown>) => {
        saved.push(args);
        return { botId: "planner", workspaceId: "ws-a", layer: args["layer"], content: args["content"], eventId: 1 };
      },
    };
    const deps = wrapperDeps(hooks, plain, {
      useCommand: (cmd, handler) => {
        registrations.push({ cmd, handler });
      },
    });
    const render = (): unknown => {
      hooks.beginRender();
      const tree = WorkbenchCommandHoldWrapper(undefined, deps);
      hooks.runEffects();
      return tree;
    };
    render();
    await flush();
    render();
    await flush();
    const editReg = registrations.find((r) => (r.cmd as { id?: string })?.id === "lihui.workbench.edit-conventions");
    assert.ok(editReg, "edit-conventions command mounted");
    (editReg.handler as () => void)();

    let tree = render();
    const editor = findByProp(tree, "data-conventions-editor")[0];
    assert.ok(editor, "conventions editor rendered");
    assert.equal(editor.props["value"], "- old rule\n", "textarea initialized from loaded content (draft state)");
    (editor.props["onChange"] as (e: unknown) => void)({ target: { value: "- edited rule\n" } });

    tree = render();
    const editorAfter = findByProp(tree, "data-conventions-editor")[0];
    assert.equal(editorAfter?.props["value"], "- edited rule\n", "controlled textarea shows the edit");
    const save = findByProp(tree, "data-conventions-save")[0];
    assert.ok(save, "save button rendered");
    (save.props["onClick"] as () => void)();
    await flush();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.["botId"], "planner");
    assert.equal(saved[0]?.["layer"], "bot");
    assert.equal(saved[0]?.["content"], "- edited rule\n", "exact edited non-empty text saved, never \"\"");
  });
});

// ---------------------------------------------------------------------------
// 4. Locale consistency
// ---------------------------------------------------------------------------

describe("PR #9: locale consistency (no mixed EN/ZH)", () => {
  const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

  function renderAll(locale: "en" | "zh"): unknown[] {
    const snapshot: WorkbenchSnapshot = {
      workspaces: [
        {
          workspace: { workspaceId: "ws-a", name: "Alpha", dir: "/tmp/a", defaultDevModel: null, defaultReviewModel: null, agentsMdPath: null },
          agentSessions: [], bots: [
            {
              bot: { botId: "unbound", name: "Unbound", role: "", workspaceId: "ws-a", mainModel: null, reflectModel: null, sessionId: null },
              session: null,
              executions: [],
            },
            {
              bot: { botId: "planner", name: "Planner", role: "", workspaceId: "ws-a", mainModel: null, reflectModel: null, sessionId: "sess-1" },
              session: null,
              executions: [],
            },
          ],
        },
      ],
    };
    const env = envOf({ locale });
    return [
      WorkbenchRailSection({ snapshot, createOpen: true, createValues: { workspaceId: "", workspaceName: "", workspaceDir: "", botId: "", botName: "", model: "" } }, env),
      BotSessionHeader(
        {
          session: "sess-1",
          header: {
            botId: "planner",
            workspaceId: "ws-a",
            sessionId: "sess-1",
            part: 1,
            epoch: 2,
            contextTokens: null,
            usableTokens: null,
            percent: null,
            pendingRollover: true,
          },
        },
        env,
      ),
      ConventionsPanel({ botId: "planner", content: "- rule\n" }, env),
      CognitionPanel({ panel: { botId: "planner", current: "# v1\n", history: [], pendingChecks: [] } }, env),
      CreateWorkspaceBotModal({ values: { workspaceId: "", workspaceName: "", workspaceDir: "", botId: "", botName: "", model: "" } }, env),
    ];
  }

  it("en: every visible string is English (zero CJK)", () => {
    for (const tree of renderAll("en")) {
      for (const s of visibleStrings(tree)) {
        assert.ok(!CJK.test(s), `unexpected CJK in en render: ${JSON.stringify(s)}`);
      }
    }
    assert.equal(validateCreateWorkspaceBotForm({ workspaceId: "", workspaceName: "", workspaceDir: "", botId: "", botName: "", model: "" }, "en"), "Please enter a workspace name");
    assert.equal(botHeaderModel({ botId: "p", workspaceId: "w", sessionId: "s", part: 1, epoch: 1, contextTokens: null, usableTokens: null, percent: null, pendingRollover: false }, "en").usageLabel, "context unknown");
    const all = renderAll("en").map(textOf).join(" ");
    assert.match(all, /Click to initialize session|No session yet/);
    assert.match(all, /Create/);
  });

  it("zh: every UI label is Chinese (no English UI words)", () => {
    const all = renderAll("zh").map((t) => `${visibleStrings(t).join(" ")}`).join(" ");
    assert.match(all, /点击初始化会话/);
    assert.match(all, /创建/);
    assert.match(all, /保存/);
    assert.doesNotMatch(all, /\b(Create|Save|Cancel|Collapse|Expand|History|Pending checks|Start new segment|Click to initialize session|Please enter)\b/);
    assert.equal(validateCreateWorkspaceBotForm({ workspaceId: "", workspaceName: "", workspaceDir: "", botId: "", botName: "", model: "" }, "zh"), "请填写工作区名称");
  });

  it("locale detection: explicit wins; zh* → zh; anything else → en", () => {
    assert.equal(resolveWorkbenchLocale("en"), "en");
    assert.equal(resolveWorkbenchLocale("zh"), "zh");
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
      Object.defineProperty(globalThis, "navigator", { value: { language: "zh-TW" }, configurable: true });
      assert.equal(resolveWorkbenchLocale(undefined), "zh", "zh-* browser language → zh");
      assert.equal(resolveWorkbenchLocale("en"), "en", "explicit wins over the browser language");
      Object.defineProperty(globalThis, "navigator", { value: { language: "fr-FR" }, configurable: true });
      assert.equal(resolveWorkbenchLocale(undefined), "en", "non-Chinese browser language → en");
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    }
    // Catalogs stay parallel: every en key has a zh entry.
    for (const key of Object.keys(messages.en) as Array<keyof typeof messages.en>) {
      assert.ok(typeof messages.zh[key] === "string" && messages.zh[key].length > 0, `zh.${key} present`);
    }
  });
});
