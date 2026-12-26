// PR #14 §1 tests: one-shot (reflection + segment) model resolution
// order (reflectModel → mainModel → bound session's selected model
// object), pre-flight `no_model` with NO session created, immediate
// terminal-failure exit (never the poll timeout), always-archive of
// made one-shot sessions, idle `no_model` backoff vs manual retry,
// and the effective-model reflection status label.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { piRoamModelChoice, normalizeSessionModelChoice } from "../piroam-host.ts";
import { sessionControlTerminalFailure } from "../server.ts";
import {
  createTempWorkbench,
  writeBotFile,
  type TempWorkbench,
} from "./helpers.ts";

const SENDER = `<sender kind="person" person="u1" name="Ubuntu"/>`;
const EVENT_TS = "2026-12-25T00:00:00.000Z";
const EVENT_MS = Date.parse(EVENT_TS);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function seedMaterial(
  tmp: TempWorkbench,
  sessionId: string,
  content = "一次性会话验收 zzpr14oneshot",
): Promise<number> {
  const captured = await tmp.server.captureEvents(sessionId, {
    events: [
      {
        actor: "user" as const,
        kind: "message" as const,
        content,
        ts: EVENT_TS,
        dedupeKey: `msg:pr14:${sessionId}:${content.length}`,
      },
    ],
  });
  const eventId = captured.eventIds[0] ?? 1;
  // Write cognition as a plain file (no audit event with a real-now
  // timestamp, which would defeat the idle gates' fake-clock times).
  writeBotFile(tmp.dataDir, "planner", "cognition.md", `# 认知\n\n- 初始 [#e${eventId}]\n`);
  return eventId;
}

function reflectCalls(tmp: TempWorkbench): string[] {
  return tmp.fakeHost.makeWorkspaceCalls
    .filter((call) => call.name.startsWith("workbench-reflect-"))
    .map((call) => call.name);
}

/**
 * Answer every made one-shot session like the PR #12 host-runner
 * test: segment prompts get title/summary JSON, reflection prompts
 * get cognition JSON anchored at `eventId`. `failReflection` instead
 * settles reflection sessions as a terminal `no_model` failure;
 * `hangReflection` leaves them `working` (timeout path).
 */
async function driveOneShotSessions(
  tmp: TempWorkbench,
  promise: Promise<unknown>,
  eventId: number,
  options: { failReason?: string | undefined; hangReflection?: boolean | undefined } = {},
): Promise<void> {
  let done = false;
  void promise.finally(() => {
    done = true;
  });
  const answered = new Set<string>();
  const deadline = Date.now() + 20_000;
  while (!done && Date.now() < deadline) {
    for (const [name, sid] of tmp.fakeHost.sessionsByName) {
      if (!name.startsWith("workbench-reflect-") || answered.has(sid)) continue;
      const control = tmp.fakeHost.controlFor(sid);
      const prompt = control.inputs[0]?.text ?? "";
      if (prompt.length === 0) continue;
      answered.add(sid);
      if (prompt.startsWith("Summarize one chat segment")) {
        control.setAnswerText(
          JSON.stringify({ title: "分段标题 zzpr14", summary: "分段摘要 zzpr14" }),
        );
      } else if (options.failReason !== undefined) {
        control.setAnswerResult({
          state: "idle",
          answers: [],
          run: "failed",
          reason: options.failReason,
        });
      } else if (options.hangReflection === true) {
        control.setAnswerResult({ state: "working", answers: [] });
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

describe("PR #14 §1 piRoamModelChoice", () => {
  it("passes host choice objects through verbatim and parses provider/model names", () => {
    assert.deepEqual(
      piRoamModelChoice({ provider: "workbuddy", model: "Hy4.1 flash", thinking: "high" }),
      { provider: "workbuddy", model: "Hy4.1 flash", thinking: "high" },
    );
    assert.deepEqual(piRoamModelChoice({ provider: "p", model: "m" }), {
      provider: "p",
      model: "m",
      thinking: "medium",
    });
    assert.deepEqual(piRoamModelChoice("acme/dev-1"), {
      provider: "acme",
      model: "dev-1",
      thinking: "medium",
    });
    // Display names and junk stay unusable (null), never coerced.
    assert.equal(piRoamModelChoice("Hy4.1 flash · WorkBuddy (magpie)"), null);
    assert.equal(piRoamModelChoice(null), null);
    assert.equal(piRoamModelChoice({ provider: "", model: "m" }), null);
    assert.equal(normalizeSessionModelChoice({ provider: "p", model: "m", thinking: 3 })?.provider, "p");
    assert.equal(normalizeSessionModelChoice("p/m"), null);
  });
});

describe("PR #14 §1 one-shot model resolution order", () => {
  it("reflectModel wins over mainModel and the session selection", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 10_000 });
    try {
      const { sessionId } = await setupBot(tmp, "planner", {
        reflectModel: "fast/model",
        mainModel: "main/model",
      });
      tmp.fakeHost.modelInfoBySession.set(sessionId, {
        choice: { provider: "sess", model: "chosen", thinking: "low" },
      });
      const eventId = await seedMaterial(tmp, sessionId);
      const promise = tmp.server.requestReflection("planner");
      await driveOneShotSessions(tmp, promise, eventId);
      const status = await promise;
      assert.equal(status.status, "succeeded");
      const calls = tmp.fakeHost.makeWorkspaceCalls.filter((c) => c.name.startsWith("workbench-reflect-"));
      assert.ok(calls.length >= 2);
      assert.ok(calls.every((c) => c.model === "fast/model"), "every one-shot used reflectModel");
    } finally {
      tmp.cleanup();
    }
  });

  it("mainModel wins over the session selection when reflectModel is null", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 10_000 });
    try {
      const { sessionId } = await setupBot(tmp, "planner", { mainModel: "main/model" });
      tmp.fakeHost.modelInfoBySession.set(sessionId, {
        choice: { provider: "sess", model: "chosen" },
      });
      const eventId = await seedMaterial(tmp, sessionId);
      const promise = tmp.server.requestReflection("planner");
      await driveOneShotSessions(tmp, promise, eventId);
      assert.equal((await promise).status, "succeeded");
      const calls = tmp.fakeHost.makeWorkspaceCalls.filter((c) => c.name.startsWith("workbench-reflect-"));
      assert.ok(calls.every((c) => c.model === "main/model"));
    } finally {
      tmp.cleanup();
    }
  });

  it("falls back to the bound session's selected model OBJECT when both registry models are null/unusable", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 10_000 });
    try {
      // reflectModel configured but not host-usable (no provider/model
      // shape): resolution must fall through to the session choice.
      const { sessionId } = await setupBot(tmp, "planner", {
        reflectModel: "Hy4.1 flash · WorkBuddy (magpie)",
      });
      const choice = { provider: "workbuddy", model: "Hy4.1 flash", thinking: "high" as const };
      tmp.fakeHost.modelInfoBySession.set(sessionId, { choice });
      const eventId = await seedMaterial(tmp, sessionId);
      const promise = tmp.server.requestReflection("planner");
      await driveOneShotSessions(tmp, promise, eventId);
      assert.equal((await promise).status, "succeeded");
      const calls = tmp.fakeHost.makeWorkspaceCalls.filter((c) => c.name.startsWith("workbench-reflect-"));
      assert.ok(calls.length >= 2, "segment + reflection ran one-shot sessions");
      assert.ok(
        calls.every((c) => typeof c.model === "object" && c.model !== null && c.model.provider === "workbuddy"),
        "host received the raw choice object, never a display string",
      );
      assert.deepEqual(calls[0]?.model, choice);
      assert.equal((await tmp.server.reflectionStatus("planner")).reflectModel, "workbuddy/Hy4.1 flash");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #14 §1.2 pre-flight no_model creates NO session", () => {
  it("records failed/no_model, leaves the cursor, and still segments deterministically", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 10_000 });
    try {
      const { sessionId } = await setupBot(tmp);
      await seedMaterial(tmp, sessionId, `${SENDER}无模型也应分段 zzpr14pre`);
      const status = await tmp.server.requestReflection("planner");
      assert.equal(status.status, "failed");
      assert.match(status.reason, /no_model/);
      assert.equal(status.lastEventId, 0, "reflection cursor unchanged");
      assert.equal(reflectCalls(tmp).length, 0, "no one-shot session was created");
      assert.equal(tmp.fakeHost.archivedSessions.length, 0);
      const panel = await tmp.server.cognitionPanel("planner");
      const segment = (panel.episodes ?? []).find((e) => e.kind === "chat_segment");
      assert.ok(segment, "deterministic segmentation still happened");
      assert.ok(!segment.title.includes("<sender"), `segment title leaked tag: ${segment.title}`);
      assert.match(segment.title, /无模型也应分段/);
      assert.equal(status.reflectModel, null, "no effective model to show");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #14 §1.3/§1.4 immediate failure + always archive", () => {
  it("a terminal no_model failure exits at once (not the 120s timeout) and archives every made session", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 120_000 });
    try {
      const { sessionId } = await setupBot(tmp, "planner", { reflectModel: "fast/model" });
      const eventId = await seedMaterial(tmp, sessionId);
      const started = Date.now();
      const promise = tmp.server.requestReflection("planner");
      await driveOneShotSessions(tmp, promise, eventId, { failReason: "no_model" });
      const status = await promise;
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 10_000, `failure must be immediate, took ${elapsed}ms`);
      assert.equal(status.status, "failed");
      assert.match(status.reason, /no_model/);
      assert.equal(status.lastEventId, 0);
      const made = new Set(
        tmp.fakeHost.makeWorkspaceCalls
          .filter((c) => c.name.startsWith("workbench-reflect-"))
          .map((c) => tmp.fakeHost.sessionsByName.get(c.name)),
      );
      assert.ok(made.size >= 1);
      for (const sid of made) {
        assert.ok(sid !== undefined && tmp.fakeHost.archivedSessions.includes(sid), `session ${sid} archived`);
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("success archives every made one-shot session (zero orphans)", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 10_000 });
    try {
      const { sessionId } = await setupBot(tmp, "planner", { reflectModel: "fast/model" });
      const eventId = await seedMaterial(tmp, sessionId);
      const promise = tmp.server.requestReflection("planner");
      await driveOneShotSessions(tmp, promise, eventId);
      assert.equal((await promise).status, "succeeded");
      const made = [...tmp.fakeHost.sessionsByName.entries()]
        .filter(([name]) => name.startsWith("workbench-reflect-"))
        .map(([, sid]) => sid);
      assert.ok(made.length >= 2);
      assert.deepEqual([...tmp.fakeHost.archivedSessions].sort(), [...made].sort());
    } finally {
      tmp.cleanup();
    }
  });

  it("timeout also archives the made session", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 800 });
    try {
      const { sessionId } = await setupBot(tmp, "planner", { reflectModel: "fast/model" });
      const eventId = await seedMaterial(tmp, sessionId);
      const promise = tmp.server.requestReflection("planner");
      await driveOneShotSessions(tmp, promise, eventId, { hangReflection: true });
      const status = await promise;
      assert.equal(status.status, "failed");
      assert.match(status.reason, /timed out/);
      const made = [...tmp.fakeHost.sessionsByName.entries()]
        .filter(([name]) => name.startsWith("workbench-reflect-"))
        .map(([, sid]) => sid);
      assert.ok(made.length >= 1);
      for (const sid of made) {
        assert.ok(tmp.fakeHost.archivedSessions.includes(sid), `timed-out session ${sid} archived`);
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("sessionControlTerminalFailure reads string and RunState-object spellings", () => {
    assert.equal(
      sessionControlTerminalFailure({ state: "idle", answers: [], run: "failed", reason: "no_model" }),
      "no_model",
    );
    assert.equal(
      sessionControlTerminalFailure({
        state: "idle",
        answers: [],
        run: { kind: "failed", reason: "model_error" },
      }),
      "model_error",
    );
    assert.equal(sessionControlTerminalFailure({ state: "working", answers: [], run: "busy" }), null);
    assert.equal(sessionControlTerminalFailure({ state: "idle", answers: [] }), null);
  });
});

describe("PR #14 §1.5 idle no_model backoff vs manual retry", () => {
  it("idle passes create no sessions while backed off, resume when a model appears; manual bypasses", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 10_000 });
    try {
      const { sessionId } = await setupBot(tmp);
      const eventId = await seedMaterial(tmp, sessionId);
      const t0 = EVENT_MS + 3_600_000;

      // First idle pass: pre-flight no_model, zero sessions.
      let views = await tmp.server.sweepIdleMemory(t0);
      assert.equal(views[0]?.status, "failed");
      assert.match(views[0]?.reason ?? "", /no_model/);
      assert.equal(reflectCalls(tmp).length, 0);

      // Repeat idle passes inside the backoff window: still no
      // sessions, recorded failure stands.
      views = await tmp.server.sweepIdleMemory(t0 + 60_000);
      assert.equal(views[0]?.status, "failed");
      views = await tmp.server.sweepIdleMemory(t0 + 120_000);
      assert.equal(views[0]?.status, "failed");
      assert.equal(reflectCalls(tmp).length, 0, "idle backoff created no new sessions");

      // Manual retry bypasses the backoff immediately (still no
      // model → still an immediate no_model failure, rule surfaced).
      const manual = await tmp.server.requestReflection("planner");
      assert.equal(manual.status, "failed");
      assert.match(manual.reason, /no_model/);
      assert.equal(reflectCalls(tmp).length, 0);

      // Configuring a model makes the NEXT MANUAL pass succeed even
      // though the idle backoff window has not elapsed.
      tmp.server.store.updateBot("planner", { reflectModel: "fast/model" });
      const manualPromise = tmp.server.requestReflection("planner");
      await driveOneShotSessions(tmp, manualPromise, eventId);
      assert.equal((await manualPromise).status, "succeeded");
    } finally {
      tmp.cleanup();
    }
  });

  it("idle reflection resumes automatically once the session model appears (inside the backoff window)", async () => {
    const tmp = createTempWorkbench({ reflectionOneShotTimeoutMs: 10_000 });
    try {
      const { sessionId } = await setupBot(tmp, "planner2");
      // seedMaterial writes cognition for "planner"; seed planner2's
      // cognition anchor through its own seed memory instead.
      const captured = await tmp.server.captureEvents(sessionId, {
        events: [
          {
            actor: "user" as const,
            kind: "message" as const,
            content: "自动恢复验收 zzpr14resume",
            ts: EVENT_TS,
            dedupeKey: "msg:pr14:resume",
          },
        ],
      });
      const eventId = captured.eventIds[0] ?? 1;
      writeBotFile(tmp.dataDir, "planner2", "cognition.md", `# 认知\n\n- 初始 [#e${eventId}]\n`);
      const t0 = EVENT_MS + 3_600_000;
      let views = await tmp.server.sweepIdleMemory(t0);
      assert.equal(views[0]?.status, "failed");
      assert.match(views[0]?.reason ?? "", /no_model/);
      assert.equal(reflectCalls(tmp).length, 0);

      // The user picks a model in the chat input box (registry still
      // null): the next idle pass resolves it and proceeds.
      tmp.fakeHost.modelInfoBySession.set(sessionId, {
        choice: { provider: "workbuddy", model: "Hy4.1 flash" },
      });
      const promise = tmp.server.sweepIdleMemory(t0 + 60_000);
      await driveOneShotSessions(tmp, promise, eventId);
      views = await promise;
      assert.equal(views[0]?.status, "succeeded", "idle resumed automatically on model availability");
      assert.ok(reflectCalls(tmp).length >= 1);
      assert.equal(views[0]?.reflectModel, "workbuddy/Hy4.1 flash");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #14 §1.6 effective reflection model label", () => {
  it("shows reflectModel, else mainModel, else the session selection — never (none) while one exists", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp, "planner", { mainModel: "main/model" });
      assert.equal((await tmp.server.reflectionStatus("planner")).reflectModel, "main/model");
      tmp.server.store.updateBot("planner", { reflectModel: "fast/model" });
      assert.equal((await tmp.server.reflectionStatus("planner")).reflectModel, "fast/model");
      tmp.server.store.updateBot("planner", { reflectModel: null, mainModel: null });
      assert.equal((await tmp.server.reflectionStatus("planner")).reflectModel, null);
      tmp.fakeHost.modelInfoBySession.set(sessionId, {
        choice: { provider: "workbuddy", model: "Hy4.1 flash" },
      });
      assert.equal(
        (await tmp.server.reflectionStatus("planner")).reflectModel,
        "workbuddy/Hy4.1 flash",
        "session selection shown instead of (none)",
      );
    } finally {
      tmp.cleanup();
    }
  });
});
