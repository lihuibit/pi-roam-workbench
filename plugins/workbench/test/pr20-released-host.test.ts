// PR #20 regressions: the idle auto-reflection
// `pi.things.things: released` stale Served-instance host bug.
//
// On real Chord the `ServerRuntime` registry value keeps returning
// the current runtime after a Served instance ends, so the old
// registry-only `isAlive()` probe never detected a released newest
// instance and background work kept calling its dead `Things`
// reference. These tests model both release shapes:
// - detected: `isAlive()` reflects the released reference state
//   (the §1 `ref.state.value` fix makes the real adapter behave
//   this way — covered directly in `piroam-host.test.ts`);
// - missed: `isAlive()` still says true, and the first real call
//   rejects with a released-handle error (§2 poison + rotate).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  WorkbenchServer,
  isReleasedHandleError,
  SESSION_HOST_UNAVAILABLE_REASON,
} from "../server.ts";
import type { SessionControl, SessionHost } from "../host.ts";
import { FakeSessionAgent, FakeSessionControl, writeBotFile } from "./helpers.ts";

const EVENT_TS = "2026-12-25T00:00:00.000Z";
const EVENT_MS = Date.parse(EVENT_TS);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function releasedError(): Error & { code: string } {
  const error = new Error("pi.things.things: released") as Error & { code: string };
  error.code = "released";
  return error;
}

// ---------------------------------------------------------------------------
// Fakes: per-instance hosts in the two release shapes
// ---------------------------------------------------------------------------

interface FakeReleasedHost {
  host: SessionHost;
  label: string;
  released: boolean;
  detectRelease: boolean;
  makeWorkspaceError: Error | null;
  modelInfo: { choice: { provider: string; model: string } } | undefined;
  makeWorkspaceCalls: string[];
  findCalls: string[];
  wakeCalls: string[];
  controlAnswerCalls: number;
  archived: string[];
  sessionsByName: Map<string, string>;
  agents: Map<string, FakeSessionAgent>;
  controls: Map<string, FakeSessionControl>;
  release(): void;
  innerControlFor(sessionId: string): FakeSessionControl;
  agentFor(sessionId: string): FakeSessionAgent;
}

function makeFakeReleasedHost(
  label: string,
  options: { detectRelease?: boolean } = {},
): FakeReleasedHost {
  const state: FakeReleasedHost = {
    host: undefined as unknown as SessionHost,
    label,
    released: false,
    detectRelease: options.detectRelease ?? true,
    makeWorkspaceError: null,
    modelInfo: undefined,
    makeWorkspaceCalls: [],
    findCalls: [],
    wakeCalls: [],
    controlAnswerCalls: 0,
    archived: [],
    sessionsByName: new Map(),
    agents: new Map(),
    controls: new Map(),
    release() {
      state.released = true;
    },
    innerControlFor(sessionId: string): FakeSessionControl {
      let control = state.controls.get(sessionId);
      if (!control) {
        control = new FakeSessionControl(sessionId);
        state.controls.set(sessionId, control);
      }
      return control;
    },
    agentFor(sessionId: string): FakeSessionAgent {
      let agent = state.agents.get(sessionId);
      if (!agent) {
        agent = new FakeSessionAgent();
        state.agents.set(sessionId, agent);
      }
      return agent;
    },
  };
  const guard = (): void => {
    if (state.released) throw releasedError();
  };
  let counter = 0;
  const controlFor = (sessionId: string): SessionControl => {
    const inner = state.innerControlFor(sessionId);
    return {
      send: async (input) => {
        guard();
        return inner.send(input);
      },
      answer: async (input) => {
        state.controlAnswerCalls += 1;
        guard();
        return inner.answer(input);
      },
      stop: async () => {
        guard();
        return inner.stop();
      },
    };
  };
  state.host = {
    async makeWorkspace(input) {
      state.makeWorkspaceCalls.push(input.name);
      if (state.makeWorkspaceError) throw state.makeWorkspaceError;
      guard();
      counter += 1;
      const sessionId = `${label}-sess-${counter}`;
      state.sessionsByName.set(input.name, sessionId);
      return { sessionId };
    },
    findSessionByName(name) {
      state.findCalls.push(name);
      guard();
      return state.sessionsByName.get(name);
    },
    sessionControl(sessionId) {
      return controlFor(sessionId);
    },
    sessionAgent(sessionId) {
      guard();
      return state.agentFor(sessionId);
    },
    primaryConversationKey(sessionId) {
      guard();
      return `primary-of-${sessionId}`;
    },
    wakeSession(sessionId) {
      state.wakeCalls.push(sessionId);
      guard();
    },
    async sessionModelInfo() {
      guard();
      return state.modelInfo;
    },
    async archiveSession(sessionId) {
      state.archived.push(sessionId);
      guard();
    },
    isAlive() {
      return state.detectRelease ? !state.released : true;
    },
  };
  return state;
}

function makeServer() {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-pr20-data-"));
  const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-pr20-proj-"));
  const server = new WorkbenchServer({
    dataDir,
    delegationReconcileIntervalMs: 0,
    reflectionOneShotTimeoutMs: 10_000,
  });
  server.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: projectDir });
  return {
    server,
    dataDir,
    projectDir,
    cleanup: () => {
      try {
        server.close();
      } catch {
        // already closed
      }
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    },
  };
}

async function setupBotWithMaterial(
  server: WorkbenchServer,
  dataDir: string,
  extra: { reflectModel?: string | null; mainModel?: string | null } = {},
): Promise<{ sessionId: string; eventId: number }> {
  server.store.registerBot({
    botId: "planner",
    name: "planner",
    workspaceId: "ws-a",
    ...(extra.reflectModel !== undefined ? { reflectModel: extra.reflectModel } : {}),
    ...(extra.mainModel !== undefined ? { mainModel: extra.mainModel } : {}),
  });
  const bot = await server.ensureBotSession("planner");
  assert.ok(bot.sessionId, "Bot session bound through the alive host");
  const sessionId = bot.sessionId;
  const captured = await server.captureEvents(sessionId, {
    events: [
      {
        actor: "user",
        kind: "message",
        content: "宿主释放验收 zzpr20",
        ts: EVENT_TS,
        dedupeKey: "msg:pr20:material",
      },
    ],
  });
  const eventId = captured.eventIds[0] ?? 1;
  writeBotFile(dataDir, "planner", "cognition.md", `# 认知\n\n- 初始 [#e${eventId}]\n`);
  return { sessionId, eventId };
}

/** Answer every pending one-shot session on `state` like the PR #14 driver. */
async function driveOneShots(
  state: FakeReleasedHost,
  promise: Promise<unknown>,
  eventId: number,
): Promise<void> {
  let done = false;
  void promise.finally(() => {
    done = true;
  });
  const answered = new Set<string>();
  const deadline = Date.now() + 20_000;
  while (!done && Date.now() < deadline) {
    for (const [name, sid] of state.sessionsByName) {
      if (!name.startsWith("workbench-reflect-") || answered.has(sid)) continue;
      const control = state.innerControlFor(sid);
      const prompt = control.inputs[0]?.text ?? "";
      if (prompt.length === 0) continue;
      answered.add(sid);
      if (prompt.startsWith("Summarize one chat segment")) {
        control.setAnswerText(
          JSON.stringify({ title: "分段标题 zzpr20", summary: "分段摘要 zzpr20" }),
        );
      } else {
        control.setAnswerText(
          JSON.stringify({
            cognition: `# 认知\n\n- 已整理 [#e${eventId}]\n`,
            pendingChecks: [],
            episodes: [],
          }),
        );
      }
    }
    await sleep(20);
  }
}

function reflectCalls(state: FakeReleasedHost): string[] {
  return state.makeWorkspaceCalls.filter((name) => name.startsWith("workbench-reflect-"));
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

describe("PR #20: isReleasedHandleError classification", () => {
  it("code and message spellings classify; other errors do not", () => {
    assert.equal(isReleasedHandleError(releasedError()), true);
    assert.equal(isReleasedHandleError(new Error("pi.things.things: released")), true);
    assert.equal(isReleasedHandleError("pi.things.things: released"), true);
    // Real Chord released errors carry code "released" with a
    // different message ("…: ended") — the code must classify them.
    const chordStyle = new Error("pi.things.things: ended") as Error & { code: string };
    chordStyle.code = "released";
    assert.equal(isReleasedHandleError(chordStyle), true);
    assert.equal(isReleasedHandleError(new Error("pi.things.things: ended")), false);
    assert.equal(isReleasedHandleError(new Error("boom")), false);
    assert.equal(isReleasedHandleError(null), false);
    assert.equal(isReleasedHandleError(undefined), false);
    assert.equal(isReleasedHandleError({ code: "released" }), true);
  });
});

// ---------------------------------------------------------------------------
// Idle reflection: detected release (registry-style probe via isAlive)
// ---------------------------------------------------------------------------

describe("PR #20: idle sweep after the newer instance is released", () => {
  it("detected release: reflection succeeds through the older alive host, B never attempted", async () => {
    const tmp = makeServer();
    const hostA = makeFakeReleasedHost("A", { detectRelease: true });
    const hostB = makeFakeReleasedHost("B", { detectRelease: true });
    try {
      await tmp.server.startupRecovery;
      tmp.server.registerSessionHost(hostA.host);
      const { eventId } = await setupBotWithMaterial(tmp.server, tmp.dataDir, {
        reflectModel: "fast/model",
      });
      tmp.server.registerSessionHost(hostB.host);
      hostB.release();

      const t0 = EVENT_MS + 3_600_000;
      const promise = tmp.server.sweepIdleMemory(t0);
      await driveOneShots(hostA, promise, eventId);
      const views = await promise;
      assert.equal(views[0]?.status, "succeeded", `reason=${views[0]?.reason}`);
      assert.equal(hostB.makeWorkspaceCalls.length, 0, "released newest host never attempted");
      assert.ok(reflectCalls(hostA).length >= 2, "segment + reflection ran through A");
      assert.equal(views[0]?.lastEventId, eventId, "cursor advanced through A");
      assert.doesNotMatch(views[0]?.reason ?? "", /released/);
      assert.equal(tmp.server.currentSessionHost(), hostA.host);
    } finally {
      tmp.cleanup();
    }
  });

  it("detection miss: first call on B rejects released -> poison B, rotate to A, succeed", async () => {
    const tmp = makeServer();
    const hostA = makeFakeReleasedHost("A", { detectRelease: true });
    const hostB = makeFakeReleasedHost("B", { detectRelease: false });
    try {
      await tmp.server.startupRecovery;
      tmp.server.registerSessionHost(hostA.host);
      const { eventId } = await setupBotWithMaterial(tmp.server, tmp.dataDir, {
        reflectModel: "fast/model",
      });
      tmp.server.registerSessionHost(hostB.host);
      hostB.release();
      assert.equal(hostB.host.isAlive?.(), true, "detection miss modeled: probe still says alive");

      const t0 = EVENT_MS + 3_600_000;
      const promise = tmp.server.sweepIdleMemory(t0);
      await driveOneShots(hostA, promise, eventId);
      const views = await promise;
      assert.equal(views[0]?.status, "succeeded", `reason=${views[0]?.reason}`);
      assert.equal(
        hostB.makeWorkspaceCalls.length,
        1,
        "B attempted once (segmentation), then poisoned; reflection never tried it again",
      );
      assert.ok(reflectCalls(hostA).length >= 2, "segment + reflection completed through A");
      assert.equal(views[0]?.lastEventId, eventId, "cursor advanced after rotation");
      assert.match(
        tmp.server.lastMemoryLoopError?.message ?? "",
        /session host released/,
        "rotation recorded on lastMemoryLoopError instead of silence",
      );
      assert.equal(tmp.server.currentSessionHost(), hostA.host, "poisoned B never handed out again");
    } finally {
      tmp.cleanup();
    }
  });

  it("non-released errors are never retried on another host", async () => {
    const tmp = makeServer();
    const hostA = makeFakeReleasedHost("A", { detectRelease: true });
    const hostB = makeFakeReleasedHost("B", { detectRelease: true });
    try {
      await tmp.server.startupRecovery;
      tmp.server.registerSessionHost(hostA.host);
      await setupBotWithMaterial(tmp.server, tmp.dataDir, { reflectModel: "fast/model" });
      tmp.server.registerSessionHost(hostB.host);
      hostB.makeWorkspaceError = new Error("boom-host (test)");

      const t0 = EVENT_MS + 3_600_000;
      const views = await tmp.server.sweepIdleMemory(t0);
      assert.equal(views[0]?.status, "failed");
      assert.match(views[0]?.reason ?? "", /boom-host/);
      assert.equal(views[0]?.lastEventId, 0, "cursor untouched on failure");
      assert.equal(
        reflectCalls(hostA).length,
        0,
        "a non-released failure must not rotate to A (the setup Bot session is A's only make)",
      );
      assert.ok(hostB.makeWorkspaceCalls.length >= 1, "B was attempted");
      assert.equal(
        tmp.server.currentSessionHost(),
        hostB.host,
        "B is not poisoned by a non-released error",
      );
    } finally {
      tmp.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Idle reflection: all hosts dead
// ---------------------------------------------------------------------------

describe("PR #20: all hosts released", () => {
  it("records failed/unavailable with cursor untouched and NO no_model backoff; a later tick with a new host succeeds", async () => {
    const tmp = makeServer();
    const hostA = makeFakeReleasedHost("A", { detectRelease: true });
    const hostB = makeFakeReleasedHost("B", { detectRelease: true });
    try {
      await tmp.server.startupRecovery;
      tmp.server.registerSessionHost(hostA.host);
      // No registry model: the session's selected model (via the
      // host) is the only source — with every host released there
      // is nobody to ask, which must not read as "no model".
      const { eventId } = await setupBotWithMaterial(tmp.server, tmp.dataDir, {});
      tmp.server.registerSessionHost(hostB.host);
      hostA.release();
      hostB.release();

      const t0 = EVENT_MS + 3_600_000;
      const views = await tmp.server.sweepIdleMemory(t0);
      assert.equal(views[0]?.status, "failed");
      assert.equal(views[0]?.reason, SESSION_HOST_UNAVAILABLE_REASON);
      assert.doesNotMatch(views[0]?.reason ?? "", /no_model/, "must not conflate with no_model");
      assert.equal(views[0]?.lastEventId, 0, "reflection cursor untouched");
      assert.equal(views[0]?.lastEpisodeId, 0, "episode cursor untouched");

      // A new alive host registers; the very next tick (well inside
      // any 15-minute no_model backoff window) must succeed.
      const hostC = makeFakeReleasedHost("C", { detectRelease: true });
      hostC.modelInfo = { choice: { provider: "fast", model: "model" } };
      tmp.server.registerSessionHost(hostC.host);
      const promise = tmp.server.sweepIdleMemory(t0 + 60_000);
      await driveOneShots(hostC, promise, eventId);
      const views2 = await promise;
      assert.equal(views2[0]?.status, "succeeded", `reason=${views2[0]?.reason}`);
      assert.equal(views2[0]?.lastEventId, eventId, "cursor advanced once C served");
      assert.ok(reflectCalls(hostC).length >= 1, "one-shot ran through the new host C");
    } finally {
      tmp.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Manual path unchanged
// ---------------------------------------------------------------------------

describe("PR #20: manual RPC path stays pinned to the calling host", () => {
  it("requestReflection inside runWithSessionHost uses B (and fails there), never A", async () => {
    const tmp = makeServer();
    const hostA = makeFakeReleasedHost("A", { detectRelease: true });
    const hostB = makeFakeReleasedHost("B", { detectRelease: false });
    try {
      await tmp.server.startupRecovery;
      tmp.server.registerSessionHost(hostA.host);
      await setupBotWithMaterial(tmp.server, tmp.dataDir, { reflectModel: "fast/model" });
      tmp.server.registerSessionHost(hostB.host);
      hostB.release();

      const status = await tmp.server.runWithSessionHost(hostB.host, () =>
        tmp.server.requestReflection("planner"),
      );
      assert.equal(status.status, "failed");
      assert.match(status.reason, /released/);
      assert.equal(
        reflectCalls(hostA).length,
        0,
        "manual path must not rotate to A (the setup Bot session is A's only make)",
      );
      assert.ok(hostB.makeWorkspaceCalls.length >= 1, "the calling host B was used");
      // The released failure still poisons B for FUTURE background work.
      assert.equal(tmp.server.currentSessionHost(), hostA.host);
    } finally {
      tmp.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Other background timers: delegation reconciler, steward wake, startup
// ---------------------------------------------------------------------------

describe("PR #20: delegation reconciler rotates past a released newest host", () => {
  it("dispatch: find/make on released B (detection miss) rotates to A and runs", async () => {
    const tmp = makeServer();
    const hostA = makeFakeReleasedHost("A", { detectRelease: true });
    const hostB = makeFakeReleasedHost("B", { detectRelease: false });
    try {
      await tmp.server.startupRecovery;
      tmp.server.registerSessionHost(hostA.host);
      const { sessionId } = await setupBotWithMaterial(tmp.server, tmp.dataDir, {
        mainModel: "acme/main",
      });
      tmp.server.registerSessionHost(hostB.host);
      hostB.release();

      const delegation = await tmp.server.delegateToAgent(sessionId, {
        role: "dev",
        brief: "dispatch rotation zzpr20",
      });
      assert.equal(delegation.status, "running", `error=${delegation.error}`);
      assert.ok(delegation.execSession?.startsWith("A-"), "execution session made through A");
      assert.equal(hostB.findCalls.length, 1, "B was tried first (detection miss)");
      assert.equal(tmp.server.currentSessionHost(), hostA.host, "B poisoned after its released failure");

      // Finish + deliver through A.
      hostA.innerControlFor(delegation.execSession!).setAnswerText("done zzpr20");
      hostA.innerControlFor(sessionId).setAnswerResult({ state: "idle", answers: [] });
      const sweep = await tmp.server.reconcileDelegations();
      assert.ok(
        sweep.outcomes.every((o) => o.error === null),
        `no released errors left: ${JSON.stringify(sweep.outcomes)}`,
      );
      const checked = await tmp.server.checkDelegation(sessionId, { execId: delegation.execId });
      assert.equal(checked.delegation?.status, "done");
      assert.equal(checked.delegation?.delivered, true);
    } finally {
      tmp.cleanup();
    }
  });

  it("status read + delivery: released B poisons on answer(), rotates to A, diagnostic recorded", async () => {
    const tmp = makeServer();
    const hostA = makeFakeReleasedHost("A", { detectRelease: true });
    const hostB = makeFakeReleasedHost("B", { detectRelease: false });
    try {
      await tmp.server.startupRecovery;
      tmp.server.registerSessionHost(hostA.host);
      const { sessionId } = await setupBotWithMaterial(tmp.server, tmp.dataDir, {
        mainModel: "acme/main",
      });
      const delegation = await tmp.server.delegateToAgent(sessionId, {
        role: "dev",
        brief: "status rotation zzpr20",
      });
      assert.equal(delegation.status, "running");
      assert.ok(delegation.execSession?.startsWith("A-"));

      tmp.server.registerSessionHost(hostB.host);
      hostB.release();
      hostA.innerControlFor(delegation.execSession!).setAnswerText("finished zzpr20");
      hostA.innerControlFor(sessionId).setAnswerResult({ state: "idle", answers: [] });

      const sweep = await tmp.server.reconcileDelegations();
      assert.ok(
        sweep.outcomes.every((o) => o.error === null || !o.error.includes("released")),
        `zero released errors in sweep outcomes: ${JSON.stringify(sweep.outcomes)}`,
      );
      assert.ok(hostB.controlAnswerCalls >= 1, "B's status read was attempted and rejected released");
      assert.match(
        tmp.server.lastReconcileError?.message ?? "",
        /session host released/,
        "rotation diagnostic preserved on lastReconcileError",
      );
      const checked = await tmp.server.checkDelegation(sessionId, { execId: delegation.execId });
      assert.equal(checked.delegation?.status, "done");
      assert.equal(checked.delegation?.delivered, true, "delivery landed through A");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #20: steward wake + startup recovery rotate past a released newest host", () => {
  it("wakeBotWorker: released B wake poisons and retries on A", async () => {
    const tmp = makeServer();
    const hostA = makeFakeReleasedHost("A", { detectRelease: true });
    const hostB = makeFakeReleasedHost("B", { detectRelease: false });
    try {
      await tmp.server.startupRecovery;
      tmp.server.registerSessionHost(hostA.host);
      const { sessionId } = await setupBotWithMaterial(tmp.server, tmp.dataDir, {});
      tmp.server.registerSessionHost(hostB.host);
      hostB.release();

      const bot = tmp.server.store.getBot("planner");
      assert.ok(bot);
      await tmp.server.wakeBotWorker(bot);
      assert.deepEqual(hostB.wakeCalls, [sessionId], "B wake attempted once");
      assert.deepEqual(hostA.wakeCalls, [sessionId], "wake retried and landed on A");
      assert.match(tmp.server.lastWakeError?.message ?? "", /session host released/);
      assert.equal(tmp.server.currentSessionHost(), hostA.host);
    } finally {
      tmp.cleanup();
    }
  });

  it("recoverBotSessionsOnStartup: setCompaction rotates to A when B is released", async () => {
    const tmp = makeServer();
    const hostA = makeFakeReleasedHost("A", { detectRelease: true });
    const hostB = makeFakeReleasedHost("B", { detectRelease: false });
    try {
      await tmp.server.startupRecovery;
      tmp.server.store.registerBot({
        botId: "planner",
        name: "planner",
        workspaceId: "ws-a",
        sessionId: "sess-prebound",
      });
      tmp.server.registerSessionHost(hostA.host);
      tmp.server.registerSessionHost(hostB.host);
      hostB.release();

      const result = await tmp.server.recoverBotSessionsOnStartup();
      assert.deepEqual(result, { disabled: ["sess-prebound"], failed: [], missing: [] });
      assert.equal(hostA.agentFor("sess-prebound").calls.length, 1, "compaction disabled through A");
      assert.equal(tmp.server.currentSessionHost(), hostA.host);
    } finally {
      tmp.cleanup();
    }
  });
});
