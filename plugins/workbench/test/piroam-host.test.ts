import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPiRoamSessionHost, isReleasedHandleError } from "../piroam-host.ts";

/**
 * Strict `#private`-field regression tests for the Pi Roam 1.10.0
 * hotfix (PR #8): real Chord classes keep state in ES `#private`
 * fields, so extracting an instance method into a bare variable and
 * calling it detached (`const fn = obj.method; fn(...)`) throws
 * `TypeError: Cannot read private member … from an object whose class
 * did not declare it`. Every fake below is a REAL class whose every
 * method/getter first touches its `#…State` field — so ANY detached
 * call anywhere along the `createPiRoamSessionHost` paths exercised
 * here (host.root, ctx.get, things.pi/makeWorkspace, OneThing thing
 * value/watch, watched stop, children/list watch, SessionControl
 * send/answer/stop, agent setCompaction) immediately fails the test.
 *
 * Also covered: lazy `ServerRuntime` resolution (registry value
 * absent at construction, populated later), the captured
 * `thisDeviceOneThing` fallback, and underlying-error surfacing in
 * the folder-binding failure.
 */

const ONE_THING = { name: "test.one-thing" };
const CONTROL = { name: "pi.sessions.control" };
const WORKSPACE = { name: "pi.things.workspace" };
const THINGS_LIST = { name: "pi.things.list" };
const AGENT = { name: "pi.sessions.agent-thing" };
const PROBE = { name: "test.probe" };
const SESSION_KIND = { name: "pi.sessions.session" };

// ---------------------------------------------------------------------------
// Real `#private`-field classes (each method touches its private state first)
// ---------------------------------------------------------------------------

interface HostState {
  ctx: PrivateCtx;
  rootCalls: unknown[];
}

class PrivateHost {
  #hostState: HostState;
  constructor(state: HostState) {
    this.#hostState = state;
  }
  async root(fn: (root: PrivateCtx) => Promise<unknown>, context: unknown): Promise<unknown> {
    const state = this.#hostState;
    state.rootCalls.push(context);
    return fn(state.ctx);
  }
}

interface CtxState {
  handlers: Map<string, (params: Record<string, unknown>) => unknown>;
  getCalls: Array<{ name: unknown; params: Record<string, unknown> }>;
}

class PrivateCtx {
  #ctxState: CtxState;
  constructor(state: CtxState) {
    this.#ctxState = state;
  }
  async get(contract: { name?: unknown }, params: Record<string, unknown>): Promise<unknown> {
    const state = this.#ctxState;
    state.getCalls.push({ name: contract?.name, params });
    const handler = state.handlers.get(String(contract?.name));
    if (!handler) throw new Error(`unexpected contract ${String(contract?.name)}`);
    return handler(params);
  }
}

interface ThingsState {
  piId: string;
  piCalls: number;
  madeArgs: Array<Record<string, unknown>>;
  sessions: Map<string, string>;
}

class PrivateThings {
  #thingsState: ThingsState;
  constructor(state: ThingsState) {
    this.#thingsState = state;
  }
  async pi(_args: unknown, _ctx: unknown): Promise<string> {
    this.#thingsState.piCalls += 1;
    return this.#thingsState.piId;
  }
  async makeWorkspace(args: Record<string, unknown>, _ctx: unknown): Promise<{ workspace: string }> {
    const state = this.#thingsState;
    state.madeArgs.push(args);
    const id = `made-${state.madeArgs.length}`;
    state.sessions.set(String(args["name"]), id);
    return { workspace: id };
  }
}

interface WatchedState {
  value: unknown;
  stopped: boolean;
  stopCalls: number;
  valueReads: number;
}

class PrivateWatched {
  #watchState: WatchedState;
  constructor(state: WatchedState) {
    this.#watchState = state;
  }
  get value(): unknown {
    this.#watchState.valueReads += 1;
    return this.#watchState.value;
  }
  stop(): void {
    this.#watchState.stopCalls += 1;
    this.#watchState.stopped = true;
  }
}

interface ThingState {
  value: string | undefined;
  watchedValue: unknown;
  valueReads: number;
  watchCalls: unknown[];
  makeWatched: () => PrivateWatched;
}

class PrivateThing {
  #thingState: ThingState;
  constructor(state: ThingState) {
    this.#thingState = state;
  }
  get value(): string | undefined {
    this.#thingState.valueReads += 1;
    return this.#thingState.value;
  }
  async watch(ctx: unknown): Promise<PrivateWatched> {
    this.#thingState.watchCalls.push(ctx);
    return this.#thingState.makeWatched();
  }
}

interface ChildrenState {
  sessions: Map<string, string>;
  watchCalls: unknown[];
  makeWatched: (rows: Array<Record<string, unknown>>) => PrivateWatched;
}

class PrivateChildren {
  #childrenState: ChildrenState;
  constructor(state: ChildrenState) {
    this.#childrenState = state;
  }
  async watch(ctx: unknown): Promise<PrivateWatched> {
    const state = this.#childrenState;
    state.watchCalls.push(ctx);
    const rows = [...state.sessions].map(([name, workspace]) => ({
      workspace,
      name,
      kind: "pi.sessions.session",
    }));
    return state.makeWatched(rows);
  }
}

interface ListState {
  rows: Array<Record<string, unknown>>;
  watchCalls: unknown[];
  makeWatched: (rows: Array<Record<string, unknown>>) => PrivateWatched;
}

class PrivateList {
  #listState: ListState;
  constructor(state: ListState) {
    this.#listState = state;
  }
  async watch(ctx: unknown): Promise<PrivateWatched> {
    const state = this.#listState;
    state.watchCalls.push(ctx);
    return state.makeWatched(state.rows);
  }
}

interface ControlState {
  sessionId: string;
  sent: Array<Record<string, unknown>>;
  answerValue: unknown;
  stopCalls: Array<Record<string, unknown> | undefined>;
}

class PrivateSessionControl {
  #controlState: ControlState;
  constructor(state: ControlState) {
    this.#controlState = state;
  }
  async send(args: Record<string, unknown>, root: unknown): Promise<null> {
    const state = this.#controlState;
    state.sent.push({ ...args, rootIsPrivateCtx: root instanceof PrivateCtx });
    return null;
  }
  async answer(_args: Record<string, unknown>, root: unknown): Promise<unknown> {
    void this.#controlState;
    if (!(root instanceof PrivateCtx)) throw new Error("SessionControl.answer root is not the private ctx");
    return this.#controlState.answerValue;
  }
  async stop(args: Record<string, unknown>, _root: unknown): Promise<{ stopped: boolean }> {
    this.#controlState.stopCalls.push(args);
    return { stopped: true };
  }
}

interface AgentState {
  calls: Array<{ params: Record<string, unknown>; input: Record<string, unknown> }>;
}

class PrivateAgent {
  #agentState: AgentState;
  constructor(state: AgentState) {
    this.#agentState = state;
  }
  async setCompaction(input: Record<string, unknown>, _root: unknown): Promise<void> {
    void this.#agentState;
    this.#agentState.calls.push({ params: {}, input });
  }
}

// ---------------------------------------------------------------------------
// World builder
// ---------------------------------------------------------------------------

type OneThingMode = "value" | "watch" | "throw";

interface PrivateWorldOptions {
  machine?: string;
  oneThingMode?: OneThingMode;
}

function createPrivateWorld(options: PrivateWorldOptions = {}) {
  const machine = options.machine ?? "machine-private";
  const mode: OneThingMode = options.oneThingMode ?? "value";
  const watched: PrivateWatched[] = [];
  const watchedStates: WatchedState[] = [];
  const makeWatched = (value: unknown): PrivateWatched => {
    const state: WatchedState = { value, stopped: false, stopCalls: 0, valueReads: 0 };
    const instance = new PrivateWatched(state);
    watched.push(instance);
    watchedStates.push(state);
    return instance;
  };

  const controlBySession = new Map<string, PrivateSessionControl>();
  const controlStates = new Map<string, ControlState>();
  const controlFor = (sessionId: string): PrivateSessionControl => {
    let control = controlBySession.get(sessionId);
    if (!control) {
      const state: ControlState = {
        sessionId,
        sent: [],
        answerValue: {
          state: "idle",
          answers: [{ text: "private answer", at: 1, author: null }],
        },
        stopCalls: [],
      };
      controlStates.set(sessionId, state);
      control = new PrivateSessionControl(state);
      controlBySession.set(sessionId, control);
    }
    return control;
  };

  const thingsState: ThingsState = {
    piId: "pi-ws-private",
    piCalls: 0,
    madeArgs: [],
    sessions: new Map(),
  };
  const things = new PrivateThings(thingsState);

  const thingState: ThingState = {
    value: mode === "value" ? machine : undefined,
    watchedValue: { rows: undefined, value: machine },
    valueReads: 0,
    watchCalls: [],
    makeWatched: () => makeWatched(machine),
  };
  // The watched shape the adapter reads is `watched.value` (a string here).
  thingState.watchedValue = machine;
  const thing = new PrivateThing(thingState);

  const childrenState: ChildrenState = {
    sessions: thingsState.sessions,
    watchCalls: [],
    makeWatched: (rows) => makeWatched(rows),
  };
  const children = new PrivateChildren(childrenState);

  const listState: ListState = {
    rows: [{ thing: "agent-thing-1", hidden: false }],
    watchCalls: [],
    makeWatched: (rows) => makeWatched(rows),
  };
  const list = new PrivateList(listState);

  const agentState: AgentState = { calls: [] };
  const agent = new PrivateAgent(agentState);

  const ctxState: CtxState = {
    handlers: new Map<string, (params: Record<string, unknown>) => unknown>([
      [
        ONE_THING.name,
        () => {
          if (mode === "throw") throw new Error("boom-one-thing");
          return { thing };
        },
      ],
      [CONTROL.name, (params) => controlFor(String(params["session"] ?? ""))],
      [WORKSPACE.name, () => ({ children })],
      [THINGS_LIST.name, () => ({ list })],
      [
        AGENT.name,
        (params) => {
          // Record the addressing params on the agent state via a wrapper
          // property the assertion reads back.
          (agentState.calls as Array<Record<string, unknown>>).push({ params });
          return agent;
        },
      ],
      [PROBE.name, () => ({ ok: true })],
    ]),
    getCalls: [],
  };
  const ctx = new PrivateCtx(ctxState);

  const hostState: HostState = { ctx, rootCalls: [] };
  const host = new PrivateHost(hostState);

  return {
    things,
    thingsState,
    host,
    hostState,
    ctx,
    ctxState,
    thing,
    thingState,
    children,
    childrenState,
    list,
    listState,
    agent,
    agentState,
    controlFor,
    controlStates,
    watched,
    watchedStates,
    makeWatched,
    machine,
    mode,
  };
}

type PrivateWorld = ReturnType<typeof createPrivateWorld>;

function privateDeps(
  world: PrivateWorld,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    things: world.things as never,
    runtime: { host: world.host } as never,
    sessionControlContract: CONTROL,
    sessionWorkspaceKind: SESSION_KIND,
    workspaceContract: WORKSPACE,
    thingsListContract: THINGS_LIST,
    agentContract: AGENT,
    oneThingContract: ONE_THING,
    thisDeviceKindName: "test.this-device",
    agentKindName: "test.agent-kind",
    rootMainConversationKey: "ROOT_MAIN_TEST",
    context: () => ({}),
    ...extra,
  };
}

describe("#private-field binding regression (Pi Roam 1.10.0 hotfix)", () => {
  it("every Chord call site preserves `this` across make/find/control/agent paths", async () => {
    const world = createPrivateWorld({ machine: "machine-private", oneThingMode: "value" });
    const placedProbe: Array<unknown> = [];
    const host = createPiRoamSessionHost(
      privateDeps(world, {
        placedLocationFn: async (
          _parent: string,
          location: { machine: string; folder: string },
          ctxArg: unknown,
        ) => {
          // The placement helper receives the runtime root Ctx; a member
          // call on it must preserve `this` (`#ctxState`).
          const probe = await (ctxArg as PrivateCtx).get(PROBE, {});
          placedProbe.push(probe);
          return { machine: location.machine, folder: `${location.folder}/` };
        },
      }) as never,
    );

    const made = await host.makeWorkspace({
      name: "workbench-exec-private-1",
      model: "acme/dev-1",
      location: "/proj",
      shared: false,
    });
    assert.equal(made.sessionId, "made-1");
    assert.deepEqual(world.thingsState.madeArgs[0], {
      kind: "pi.sessions.session",
      workspace: "pi-ws-private",
      name: "workbench-exec-private-1",
      input: {
        model: { provider: "acme", model: "dev-1", thinking: "medium" },
        location: { kind: "folder", location: { machine: "machine-private", folder: "/proj/" } },
        shared: false,
      },
      by: { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" },
    });
    assert.ok(world.thingsState.piCalls >= 1, "things.pi ran with its receiver");
    assert.ok(world.hostState.rootCalls.length >= 2, "host.root ran for machine + placement");
    assert.deepEqual(placedProbe, [{ ok: true }], "placedLocation helper got the private root ctx");
    assert.ok(
      world.ctxState.getCalls.some(
        (call) => call.name === ONE_THING.name && call.params["kind"] === "test.this-device",
      ),
      "ctx.get(OneThing, { kind }) ran with its receiver",
    );
    assert.ok(world.thingState.valueReads >= 1, "thing.value getter touched #thingState");

    // findSessionByName via children.watch.
    assert.equal(await host.findSessionByName?.("workbench-exec-private-1"), "made-1");
    assert.equal(await host.findSessionByName?.("nope"), undefined);
    assert.ok(world.childrenState.watchCalls.length >= 2, "children.watch ran with its receiver");
    assert.ok(
      world.childrenState.watchCalls.every((ctxArg) => ctxArg instanceof PrivateCtx),
      "children.watch received the private root ctx",
    );
    assert.ok(
      world.watchedStates.slice(-2).every((state) => state.stopped && state.stopCalls === 1),
      "every findSessionByName watched value was stopped with its receiver",
    );

    // SessionControl send/answer/stop on the private control class.
    const control = host.sessionControl?.("made-1");
    assert.ok(control);
    await control.send({
      text: "brief",
      author: { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" },
      requestId: "r1",
      whenBusy: "followUp",
    });
    const controlState = world.controlStates.get("made-1");
    assert.equal(controlState?.sent.length, 1);
    assert.equal(controlState?.sent[0]?.["rootIsPrivateCtx"], true);
    const answer = await control.answer({ entries: 10 });
    assert.equal(answer.state, "idle");
    assert.equal(answer.answers[0]?.text, "private answer");
    await control.stop();
    assert.equal(controlState?.stopCalls.length, 1);

    // Session agent: list.watch rows + agent.setCompaction, watched stopped.
    const watchedBefore = world.watched.length;
    const agent = host.sessionAgent?.("made-1");
    assert.ok(agent);
    await agent.setCompaction({ conversation: "ROOT_MAIN_TEST", compaction: { enabled: false } });
    assert.equal(world.agentState.calls.length, 2, "agent addressed once + setCompaction called");
    const setCall = world.agentState.calls.find((call) => "input" in call);
    assert.deepEqual(setCall?.input, {
      conversation: "ROOT_MAIN_TEST",
      compaction: { enabled: false },
    });
    assert.ok(world.listState.watchCalls.length >= 1, "list.watch ran with its receiver");
    assert.ok(world.watched.length > watchedBefore, "list watch produced a watched value");
    assert.equal(
      world.watchedStates[world.watchedStates.length - 1]?.stopped,
      true,
      "list watched value was stopped with its receiver",
    );

    assert.equal(host.primaryConversationKey?.("made-1"), "ROOT_MAIN_TEST");
  });

  it("OneThing watch path preserves `this` on thing.watch and watched.stop", async () => {
    const world = createPrivateWorld({ machine: "machine-watched", oneThingMode: "watch" });
    const host = createPiRoamSessionHost(privateDeps(world) as never);
    const made = await host.makeWorkspace({
      name: "watch-machine",
      model: null,
      location: "/proj-watch",
      shared: false,
    });
    assert.equal(made.sessionId, "made-1");
    assert.equal(world.thingState.watchCalls.length, 1);
    assert.ok(
      world.thingState.watchCalls[0] instanceof PrivateCtx,
      "thing.watch received the private root ctx as its argument",
    );
    const location = (world.thingsState.madeArgs[0]?.["input"] as { location?: { location?: { machine?: string } } })
      ?.location?.location;
    assert.equal(location?.machine, "machine-watched");
    // The watched value from the thing watch must have been stopped.
    assert.equal(world.watched.length, 1);
    assert.equal(world.watchedStates[0]?.stopped, true, "watched.stop() ran with its receiver");
    assert.equal(world.watchedStates[0]?.stopCalls, 1);
  });

  it("lazy ServerRuntime: getServerRuntime is read at call time, never at construction", async () => {
    const world = createPrivateWorld({ machine: "machine-lazy", oneThingMode: "value" });
    let runtimeValue: unknown;
    let getterCalls = 0;
    const host = createPiRoamSessionHost({
      things: world.things as never,
      getServerRuntime: () => {
        getterCalls += 1;
        return runtimeValue as never;
      },
      runtime: undefined,
      sessionControlContract: CONTROL,
      sessionWorkspaceKind: SESSION_KIND,
      workspaceContract: WORKSPACE,
      thingsListContract: THINGS_LIST,
      agentContract: AGENT,
      oneThingContract: ONE_THING,
      thisDeviceKindName: "test.this-device",
      context: () => ({}),
    } as never);
    assert.equal(getterCalls, 0, "construction must not snapshot the runtime");

    // Registry not yet populated: folder binding fails loudly, with the
    // underlying host.root-unavailable reason surfaced.
    await assert.rejects(
      () => host.makeWorkspace({ name: "lazy-early", model: null, location: "/proj", shared: false }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Cannot bind session "lazy-early" to workspace folder \/proj/);
        assert.match(error.message, /\(last error: .*host\.root/);
        return true;
      },
    );
    assert.ok(getterCalls >= 1, "runtime read lazily at call time");
    assert.equal(world.thingsState.madeArgs.length, 0, "nothing was made before the runtime existed");

    // Populated later (factory window passed): the same host now binds.
    runtimeValue = { host: world.host };
    const made = await host.makeWorkspace({
      name: "lazy-late",
      model: null,
      location: "/proj",
      shared: false,
    });
    assert.equal(made.sessionId, "made-1");
    const location = (world.thingsState.madeArgs[0]?.["input"] as { location?: { location?: { machine?: string } } })
      ?.location?.location;
    assert.equal(location?.machine, "machine-lazy");
  });

  it("direct runtime values remain supported (runtime alias + serverRuntime)", async () => {
    const privateWorld = createPrivateWorld({ machine: "machine-direct", oneThingMode: "value" });
    const host = createPiRoamSessionHost({
      things: privateWorld.things as never,
      serverRuntime: { host: privateWorld.host } as never,
      sessionControlContract: CONTROL,
      sessionWorkspaceKind: SESSION_KIND,
      oneThingContract: ONE_THING,
      thisDeviceKindName: "test.this-device",
      context: () => ({}),
    } as never);
    const made = await host.makeWorkspace({
      name: "direct-runtime",
      model: null,
      location: "/proj-direct",
      shared: false,
    });
    assert.equal(made.sessionId, "made-1");
    const location = (
      privateWorld.thingsState.madeArgs[0]?.["input"] as { location?: { location?: { machine?: string } } }
    )?.location?.location;
    assert.equal(location?.machine, "machine-direct");
  });

  it("surfaces the underlying OneThing error in the folder-binding failure", async () => {
    const world = createPrivateWorld({ oneThingMode: "throw" });
    const host = createPiRoamSessionHost(privateDeps(world) as never);
    await assert.rejects(
      () => host.makeWorkspace({ name: "unbound-boom", model: null, location: "/proj", shared: false }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /Cannot bind session "unbound-boom" to workspace folder \/proj: no local machine id resolvable/,
        );
        assert.match(error.message, /\(last error: boom-one-thing\)/);
        return true;
      },
    );
    assert.equal(world.thingsState.madeArgs.length, 0);

    // A throwing resolver is recorded first, then overwritten by the
    // later OneThing attempt — the LAST error is what surfaces.
    const world2 = createPrivateWorld({ oneThingMode: "throw" });
    const host2 = createPiRoamSessionHost(
      privateDeps(world2, {
        resolveMachineIdFn: async () => {
          throw new Error("resolver down");
        },
      }) as never,
    );
    await assert.rejects(
      () => host2.makeWorkspace({ name: "unbound-boom-2", model: null, location: "/proj", shared: false }),
      /\(last error: boom-one-thing\)/,
    );
  });

  it("captured thisDeviceOneThing fallback resolves when the root OneThing fails", async () => {
    const world = createPrivateWorld({ oneThingMode: "throw", machine: "machine-fallback" });
    const fallbackThing = new PrivateThing({
      value: "machine-fallback",
      watchedValue: "machine-fallback",
      valueReads: 0,
      watchCalls: [],
      makeWatched: () => {
        throw new Error("fallback value path must not watch");
      },
    });
    const host = createPiRoamSessionHost(
      privateDeps(world, { thisDeviceOneThing: { thing: fallbackThing } }) as never,
    );
    const made = await host.makeWorkspace({
      name: "fallback-machine",
      model: null,
      location: "/proj-fallback",
      shared: false,
    });
    assert.equal(made.sessionId, "made-1");
    const location = (world.thingsState.madeArgs[0]?.["input"] as { location?: { location?: { machine?: string } } })
      ?.location?.location;
    assert.equal(location?.machine, "machine-fallback");
  });
});

// ---------------------------------------------------------------------------
// PR #20: `isAlive()` observes the released `Things` reference state
// (the `ServerRuntime` registry value does NOT signal release on
// real Chord — it keeps returning the runtime after the instance
// ends, verified against the real peer).
// ---------------------------------------------------------------------------

describe("PR #20: isAlive observes released Things reference state", () => {
  function releasedError(): Error & { code: string } {
    const error = new Error("pi.things.things: released") as Error & { code: string };
    error.code = "released";
    return error;
  }

  /** A real-shaped Things reference: sync `state.value` watchable + RPC methods. */
  function fakeThingsRef(initialState: unknown) {
    const ref = {
      state: { value: initialState as { kind: string } | undefined },
      async pi() {
        if (ref.state.value?.kind === "ended") throw releasedError();
        return "pi-ws-pr20";
      },
      async makeWorkspace() {
        if (ref.state.value?.kind === "ended") throw releasedError();
        return { workspace: "sess-pr20" };
      },
    };
    return ref;
  }

  function hostWithThings(things: unknown, extra: Record<string, unknown> = {}) {
    return createPiRoamSessionHost({
      things: things as never,
      // The registry stays readable forever (the real-Chord bug
      // shape): only the reference state can signal release.
      getServerRuntime: () => ({ host: { root: async () => undefined } }) as never,
      sessionWorkspaceKind: SESSION_KIND,
      context: () => ({}),
      ...extra,
    } as never);
  }

  it("real-shaped release: state flips to ended while the registry value remains -> not alive", async () => {
    const things = fakeThingsRef({ kind: "live" });
    const host = hostWithThings(things);
    assert.equal(host.isAlive?.(), true, "live reference reads alive");
    const made = await host.makeWorkspace({ name: "pr20-1", model: null, location: "", shared: false });
    assert.equal(made.sessionId, "sess-pr20");

    // The Served instance ends: chord flips the reference state and
    // releases its methods; the registry value is unaffected.
    things.state.value = { kind: "ended", error: releasedError() } as never;
    assert.equal(host.isAlive?.(), false, "ended Things state reads dead despite readable registry");
    await assert.rejects(
      () => host.makeWorkspace({ name: "pr20-2", model: null, location: "", shared: false }),
      (error: unknown) => {
        assert.ok(isReleasedHandleError(error), "the released failure classifies");
        return true;
      },
    );
  });

  it("failed state with a released cause (real chord shape) reads dead; spec error shape too", () => {
    const realShape = fakeThingsRef({
      kind: "failed",
      cause: { kind: "broken", error: releasedError() },
    } as never);
    assert.equal(hostWithThings(realShape).isAlive?.(), false);

    const specShape = fakeThingsRef({ kind: "failed", error: releasedError() } as never);
    assert.equal(hostWithThings(specShape).isAlive?.(), false);
  });

  it("loading/live/missing state and a throwing state getter keep the host alive", () => {
    assert.equal(hostWithThings(fakeThingsRef({ kind: "loading" })).isAlive?.(), true);
    assert.equal(hostWithThings(fakeThingsRef({ kind: "live" })).isAlive?.(), true);
    assert.equal(hostWithThings(fakeThingsRef(undefined)).isAlive?.(), true);
    assert.equal(hostWithThings({ pi: async () => "pi" }).isAlive?.(), true, "no state at all");

    const throwing = {
      get state(): never {
        throw new Error("fake getter boom");
      },
      pi: async () => "pi",
      makeWorkspace: async () => ({ workspace: "sess" }),
    };
    assert.equal(hostWithThings(throwing).isAlive?.(), true, "a throwing getter is not a release");
  });

  it("a released ThisDevice OneThing reference also reads dead", () => {
    const things = fakeThingsRef({ kind: "live" });
    const thisDevice = { state: { value: { kind: "ended", error: releasedError() } } };
    const host = hostWithThings(things, { thisDeviceOneThing: thisDevice });
    assert.equal(host.isAlive?.(), false);
  });

  it("things supplied as a function is resolved through the same helper for the probe", () => {
    const things = fakeThingsRef({ kind: "live" });
    const host = createPiRoamSessionHost({
      things: () => things as never,
      getServerRuntime: () => ({}) as never,
      context: () => ({}),
    } as never);
    assert.equal(host.isAlive?.(), true);
    things.state.value = { kind: "ended", error: releasedError() } as never;
    assert.equal(host.isAlive?.(), false);
  });
});
