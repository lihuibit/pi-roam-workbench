import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  SessionSteward,
  buildHandoffPack,
  computeStewardThresholds,
  decideSteward,
  ensureBotSession,
  estimateTokens,
  formatHandoffPack,
  getBotSession,
  getPart,
  incrementBotSessionEpoch,
  listParts,
  normalizeStewardModelAction,
  openDatabase,
  openMemory,
  recordCompaction,
  usableTokensFromWindow,
} from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

const CONFIG = { usableTokens: 1000, cooldownMs: 60_000 };

describe("steward thresholds", () => {
  it("derives soft 0.8*U and hard 0.95*U, with window-based U as fallback", () => {
    const t = computeStewardThresholds({ usableTokens: 1000 });
    assert.equal(t.usableTokens, 1000);
    assert.equal(t.softThresholdTokens, 800);
    assert.equal(t.hardCeilingTokens, 950);

    assert.equal(usableTokensFromWindow(128_000, 16_384), 111_616);
    const fromWindow = computeStewardThresholds({ windowTokens: 128_000, reserveTokens: 16_384 });
    assert.equal(fromWindow.usableTokens, 111_616);
    assert.equal(fromWindow.softThresholdTokens, Math.floor(111_616 * 0.8));
    assert.equal(fromWindow.hardCeilingTokens, Math.floor(111_616 * 0.95));

    assert.throws(() => computeStewardThresholds({ usableTokens: 0 }), /usableTokens/);
    assert.throws(
      () => new SessionSteward({ config: { usableTokens: 1000, softThresholdRatio: 0.9, hardCeilingRatio: 0.8 } }),
      /hard ceiling/i,
    );
  });
});

describe("SessionSteward decisions", () => {
  it("returns none below the soft threshold and never calls the model", async () => {
    let calls = 0;
    const steward = new SessionSteward({
      config: CONFIG,
      modelCallback: async () => {
        calls += 1;
        return "switch";
      },
    });
    const decision = await steward.decide({ contextTokens: 799, now: 1000 });
    assert.equal(decision.action, "none");
    assert.equal(decision.source, "below-threshold");
    assert.equal(decision.deterministic, true);
    assert.equal(decision.usedModel, false);
    assert.equal(decision.handoffPack, null);
    assert.equal(calls, 0);
  });

  it("honors an explicit user switch request even below the soft threshold", async () => {
    let calls = 0;
    const steward = new SessionSteward({
      config: CONFIG,
      modelCallback: async () => {
        calls += 1;
        return "compact";
      },
    });
    const decision = await steward.decide({
      contextTokens: 10,
      userRequestedSwitch: true,
      now: 1000,
      currentGoal: "收尾",
      nextStep: "新段继续",
    });
    assert.equal(decision.action, "switch");
    assert.equal(decision.source, "manual");
    assert.equal(decision.deterministic, true);
    assert.ok(decision.handoffPack);
    assert.equal(calls, 0);
  });

  it("switches deterministically in the gray zone when work is completed, with a structured Handoff Pack", async () => {
    let calls = 0;
    const steward = new SessionSteward({
      config: CONFIG,
      modelCallback: async () => {
        calls += 1;
        return "compact";
      },
    });
    const decision = await steward.decide({
      contextTokens: 800,
      completed: true,
      now: 1000,
      part: 4,
      epoch: 7,
      currentGoal: "把端口镜像统计改成按端口聚合输出 [#e1180]",
      keyDecisions: [
        { text: "统计口径沿用 SAI 计数器", eventId: 1186 },
        "否掉每个端口单独一行的方案",
      ],
      constraints: ["不要动现有 show 命令的输出格式"],
      nextStep: "exec-3f2a 回报后重新派验收",
      runningAgents: [{ execId: "exec-3f2a", role: "开发", status: "运行中", briefEvent: 1204 }],
    });

    assert.equal(decision.action, "switch");
    assert.equal(decision.source, "deterministic");
    assert.equal(decision.deterministic, true);
    assert.equal(decision.usedModel, false);
    assert.equal(calls, 0);

    const pack = decision.handoffPack;
    assert.ok(pack);
    assert.equal(pack.part, 4);
    assert.equal(pack.epoch, 7);
    assert.match(pack.currentGoal, /按端口聚合/);
    assert.deepEqual(pack.keyDecisions[0], { text: "统计口径沿用 SAI 计数器", eventId: 1186 });
    assert.deepEqual(pack.constraints, ["不要动现有 show 命令的输出格式"]);
    assert.equal(pack.nextStep, "exec-3f2a 回报后重新派验收");
    assert.deepEqual(pack.evidenceAnchors, [1180, 1186, 1204]);
    assert.match(pack.text, /当前目标|Current goal/);
    assert.match(pack.text, /下一步|Next step/);
    assert.equal(decision.handoff, pack.text);
  });

  it("compacts deterministically in the gray zone for active work, mid-turn, and open items", async () => {
    let calls = 0;
    const make = () =>
      new SessionSteward({
        config: CONFIG,
        modelCallback: async () => {
          calls += 1;
          return "switch";
        },
      });

    const active = await make().decide({ contextTokens: 900, hasActiveWork: true, now: 1 });
    assert.equal(active.action, "compact");
    assert.equal(active.source, "deterministic");
    assert.match(active.checkpointGuidance ?? "", /Compact in place/);
    assert.equal(active.compaction?.instructions, active.checkpointGuidance);
    assert.equal(active.handoffPack, null);

    const midTurn = await make().decide({ contextTokens: 850, turnInProgress: true, now: 1 });
    assert.equal(midTurn.action, "compact");

    const waiting = await make().decide({ contextTokens: 850, hasActiveWork: true, now: 1 });
    assert.equal(waiting.action, "compact");

    const open = await make().decide({ contextTokens: 850, openItems: ["等验收结果"], now: 1 });
    assert.equal(open.action, "compact");

    const unanswered = await make().decide({
      contextTokens: 850,
      hasUnansweredQuestion: true,
      now: 1,
    });
    assert.equal(unanswered.action, "compact");

    assert.equal(calls, 0);
  });

  it("switches deterministically when the part is stale (>= 2 compactions)", async () => {
    const steward = new SessionSteward({
      config: CONFIG,
      modelCallback: async () => {
        throw new Error("model must not be called for stale parts");
      },
    });
    const decision = await steward.decide({
      contextTokens: 900,
      compactionsInCurrentPart: 2,
      now: 1,
    });
    assert.equal(decision.action, "switch");
    assert.equal(decision.source, "deterministic");
    assert.equal(decision.usedModel, false);
  });

  it("consults the injected steward model only in the ambiguous gray zone", async () => {
    let calls = 0;
    const steward = new SessionSteward({
      config: CONFIG,
      modelCallback: async (input) => {
        calls += 1;
        assert.equal(input.contextTokens, 900);
        assert.equal(input.softThresholdTokens, 800);
        assert.equal(input.hardCeilingTokens, 950);
        return { action: "compact", reason: "wrap up first" };
      },
    });
    const decision = await steward.decide({ contextTokens: 900, now: 1000 });
    assert.equal(decision.action, "compact");
    assert.equal(decision.source, "steward-model");
    assert.equal(decision.deterministic, false);
    assert.equal(decision.usedModel, true);
    assert.match(decision.reason, /wrap up first/);
    assert.equal(calls, 1);

    // String spellings from lightweight models are normalized too.
    const rolled = await decideSteward(
      { contextTokens: 900, now: 1000 },
      { config: CONFIG, modelCallback: async () => "rollover" },
    );
    assert.equal(rolled.action, "switch");
    assert.equal(rolled.source, "steward-model");
    assert.ok(rolled.handoffPack);
  });

  it("falls back deterministically when the steward model fails or is absent", async () => {
    const failing = new SessionSteward({
      config: CONFIG,
      modelCallback: async () => {
        throw new Error("model down");
      },
    });
    const failed = await failing.decide({ contextTokens: 900, now: 1 });
    assert.equal(failed.action, "switch");
    assert.equal(failed.source, "fallback");
    assert.equal(failed.usedModel, true);
    assert.match(failed.reason, /model down/);

    const absent = await new SessionSteward({ config: CONFIG }).decide({
      contextTokens: 900,
      now: 1,
    });
    assert.equal(absent.action, "switch");
    assert.equal(absent.source, "fallback");
    assert.equal(absent.usedModel, false);
  });

  it("enforces the hard ceiling deterministically at 0.95*U without the model", async () => {
    let calls = 0;
    const make = () =>
      new SessionSteward({
        config: CONFIG,
        modelCallback: async () => {
          calls += 1;
          return "compact";
        },
      });

    const idle = await make().decide({ contextTokens: 950, completed: true, now: 1 });
    assert.equal(idle.action, "switch");
    assert.equal(idle.source, "hard-ceiling");

    const active = await make().decide({ contextTokens: 999, hasActiveWork: true, now: 1 });
    assert.equal(active.action, "compact");
    assert.equal(active.source, "hard-ceiling");

    const open = await make().decide({ contextTokens: 1000, hasOpenItems: true, now: 1 });
    assert.equal(open.action, "compact");
    assert.equal(open.source, "hard-ceiling");

    assert.equal(calls, 0);
  });

  it("applies cooldown/debounce and the C/4 recheck gate against thrashing", async () => {
    const steward = new SessionSteward({ config: CONFIG });
    const first = await steward.decide({ contextTokens: 900, completed: true, now: 1000 });
    assert.equal(first.action, "switch");
    const applied = steward.applyDecision(first, { now: 1000 });
    assert.equal(applied.appliedAtMs, 1000);
    assert.equal(steward.getState().lastAction, "switch");

    const immediate = await steward.decide({ contextTokens: 900, completed: true, now: 2000 });
    assert.equal(immediate.action, "none");
    assert.equal(immediate.source, "cooldown");

    const afterCooldown = await steward.decide({
      contextTokens: 900,
      completed: true,
      now: 62_000,
    });
    assert.equal(afterCooldown.action, "switch");

    // Ephemeral seeding via decideSteward input.
    const seeded = await decideSteward(
      { contextTokens: 900, completed: true, now: 2000, lastDecisionAtMs: 1000 },
      { config: CONFIG },
    );
    assert.equal(seeded.action, "none");
    assert.equal(seeded.source, "cooldown");

    // C/4 recheck gate: after handling at base 800, context must reach
    // 800 + 0.25*800 = 1000 before another gray-zone decision. The hard
    // ceiling (950) still bypasses the gate.
    const gated = new SessionSteward({ config: CONFIG });
    const compact = await gated.decide({ contextTokens: 900, hasActiveWork: true, now: 0 });
    assert.equal(compact.action, "compact");
    gated.applyDecision(compact, { now: 0, tokensAfter: 800 });
    const tooSoon = await gated.decide({ contextTokens: 850, completed: true, now: 120_000 });
    assert.equal(tooSoon.action, "none");
    assert.equal(tooSoon.source, "recheck-gate");
    const hard = await gated.decide({ contextTokens: 960, completed: true, now: 120_000 });
    assert.equal(hard.action, "switch");
    assert.equal(hard.source, "hard-ceiling");
  });

  it("lets the hard ceiling bypass an active cooldown", async () => {
    const steward = new SessionSteward({ config: CONFIG });
    const first = await steward.decide({ contextTokens: 900, hasActiveWork: true, now: 1000 });
    assert.equal(first.action, "compact");
    steward.applyDecision(first, { now: 1000 });
    const emergency = await steward.decide({
      contextTokens: 950,
      hasActiveWork: true,
      now: 2000,
    });
    assert.equal(emergency.action, "compact");
    assert.equal(emergency.source, "hard-ceiling");
  });

  it("normalizes steward model action spellings", () => {
    assert.equal(normalizeStewardModelAction("compact"), "compact");
    assert.equal(normalizeStewardModelAction("compact_in_place"), "compact");
    assert.equal(normalizeStewardModelAction("switch"), "switch");
    assert.equal(normalizeStewardModelAction("rollover"), "switch");
    assert.equal(normalizeStewardModelAction({ decision: "switch" }), "switch");
    assert.equal(normalizeStewardModelAction({ action: "bogus" }), null);
    assert.equal(normalizeStewardModelAction(undefined), null);
  });

  it("builds a deterministic Handoff Pack with anchors from every source", () => {
    const pack = buildHandoffPack({
      part: 4,
      epoch: 7,
      currentGoal: "聚合端口镜像 [#e1180]",
      keyDecisions: [{ text: "沿用 SAI 计数器", eventId: 1186 }, "否掉逐行输出"],
      constraints: ["不要动 show 格式"],
      openItems: ["等 exec 回报"],
      nextStep: "重新派验收",
      runningAgents: [{ execId: "exec-3f2a", role: "开发", status: "运行中", briefEvent: 1204 }],
    });
    assert.equal(pack.part, 4);
    assert.equal(pack.epoch, 7);
    assert.deepEqual(pack.evidenceAnchors, [1180, 1186, 1204]);
    assert.match(pack.runningAgents[0]?.text ?? "", /exec-3f2a/);
    assert.match(pack.runningAgents[0]?.text ?? "", /\[#e1204\]/);
    assert.match(pack.text, /\[Handoff · part 4 · epoch 7\]/);
    assert.match(pack.text, /关键决定/);
    assert.equal(formatHandoffPack(pack), pack.text);
  });

  it("QA4: defers a mid-turn manual switch via pending_rollover and executes it at the turn boundary", async () => {
    const tmp = createTempMemory();
    const db = openDatabase(tmp.memory.dbPath);
    try {
      const steward = new SessionSteward({ db, botId: "planner", sessionId: "sess-1", config: CONFIG });

      const deferred = await steward.decide({
        contextTokens: 900,
        turnInProgress: true,
        userRequestedSwitch: true,
        now: 1000,
        currentGoal: "进行中的目标",
        nextStep: "回合结束后继续",
      });
      assert.equal(deferred.action, "none");
      assert.equal(deferred.source, "pending-rollover");
      let session = getBotSession(db, "planner");
      assert.equal(session?.pending_rollover, "1");
      assert.equal(session?.part, 1);
      assert.equal(steward.getState().pendingRollover, true);

      // At the hard ceiling mid-turn it compacts now, still deferring switch.
      const hard = await steward.decide({
        contextTokens: 960,
        turnInProgress: true,
        userRequestedSwitch: true,
        now: 2000,
      });
      assert.equal(hard.action, "compact");
      assert.equal(hard.source, "hard-ceiling");
      assert.equal(getBotSession(db, "planner")?.pending_rollover, "1");

      // Still mid-turn without a fresh request: no switch either.
      const midTurn = await steward.decide({
        contextTokens: 900,
        turnInProgress: true,
        completed: true,
        now: 2500,
      });
      assert.equal(midTurn.action, "compact");

      // Turn boundary: the deferred rollover fires with a Handoff Pack.
      const boundary = await steward.decide({
        contextTokens: 900,
        turnInProgress: false,
        now: 3000,
        currentGoal: "新段目标",
        nextStep: "继续推进",
      });
      assert.equal(boundary.action, "switch");
      assert.equal(boundary.source, "pending-rollover");
      assert.ok(boundary.handoffPack);
      assert.equal(boundary.handoffPack?.part, 1);

      const applied = steward.applyDecision(boundary, { now: 3000 });
      assert.equal(applied.persisted, true);
      session = getBotSession(db, "planner");
      assert.equal(session?.part, 2);
      assert.equal(session?.pending_rollover, null);
      assert.equal(steward.getState().pendingRollover, false);
      assert.match(getPart(db, "planner", 1)?.handoff ?? "", /\[Handoff/);
    } finally {
      db.close();
      tmp.cleanup();
    }
  });

  it("QA6: caps Handoff Pack size at the configured token budget", async () => {
    const big = {
      part: 3,
      epoch: 5,
      currentGoal: `当前目标 ${"x".repeat(2000)}`,
      keyDecisions: Array.from({ length: 60 }, (_, i) => ({
        text: `决定 ${i} ${"细节".repeat(30)}`,
        eventId: 1000 + i,
      })),
      constraints: Array.from({ length: 30 }, (_, i) => `约束 ${i} ${"条件".repeat(20)}`),
      openItems: Array.from({ length: 40 }, (_, i) => `未完成 ${i} ${"事项".repeat(20)}`),
      nextStep: `下一步 ${"y".repeat(1500)}`,
      runningAgents: Array.from({ length: 20 }, (_, i) => ({
        execId: `exec-${i}`,
        status: "运行中",
        briefEvent: 2000 + i,
      })),
    };

    const capped = buildHandoffPack(big);
    assert.ok(estimateTokens(capped.text) <= 1500, `tokens=${estimateTokens(capped.text)}`);
    assert.ok(capped.keyDecisions.length < 60);

    const small = buildHandoffPack(big, { maxTokens: 200 });
    assert.ok(estimateTokens(small.text) <= 200, `tokens=${estimateTokens(small.text)}`);

    // Steward config cap applies to switch decision packs too.
    const steward = new SessionSteward({
      config: { usableTokens: 1000, cooldownMs: 60_000, handoffMaxTokens: 300 },
    });
    const decision = await steward.decide({ contextTokens: 900, completed: true, now: 1, ...big, openItems: [] });
    assert.equal(decision.action, "switch");
    assert.ok(decision.handoffPack);
    assert.ok(estimateTokens(decision.handoffPack.text) <= 300);
  });
});

describe("bot_sessions / parts persistence", () => {
  it("persists epoch and part across DB close/reopen, applying compact and switch", async () => {
    const tmp = createTempMemory();
    let db: ReturnType<typeof openDatabase> | undefined;
    let reopened: ReturnType<typeof openDatabase> | undefined;
    try {
      db = openDatabase(tmp.memory.dbPath);
      const steward = new SessionSteward({
        db,
        botId: "planner",
        sessionId: "sess-1",
        config: CONFIG,
      });
      const decision = await steward.decide({
        contextTokens: 900,
        completed: true,
        now: 1000,
        currentGoal: "收尾任务",
        nextStep: "开始新任务",
      });
      assert.equal(decision.action, "switch");
      assert.equal(decision.handoffPack?.part, 1);

      const applied = steward.applyDecision(decision, { now: 1000 });
      assert.equal(applied.persisted, true);

      let session = getBotSession(db, "planner");
      assert.equal(session?.part, 2);
      assert.equal(session?.epoch, 2);
      assert.equal(session?.compactions, 0);
      let parts = listParts(db, "planner");
      assert.equal(parts.length, 2);
      assert.equal(parts[0]?.ended_at, 1000);
      assert.match(parts[0]?.handoff ?? "", /\[Handoff/);
      assert.match(parts[0]?.reason ?? "", /delivered|roll over/i);
      assert.equal(parts[1]?.ended_at, null);

      recordCompaction(db, "planner", { baseTokens: 500, now: 2000 });
      session = getBotSession(db, "planner");
      assert.equal(session?.part, 2);
      assert.equal(session?.epoch, 3);
      assert.equal(session?.compactions, 1);
      assert.equal(session?.base_tokens, 500);

      incrementBotSessionEpoch(db, "planner", 3000);
      assert.equal(getBotSession(db, "planner")?.epoch, 4);

      db.close();
      db = undefined;

      reopened = openDatabase(tmp.memory.dbPath);
      session = getBotSession(reopened, "planner");
      assert.equal(session?.part, 2);
      assert.equal(session?.epoch, 4);
      assert.equal(session?.compactions, 1);
      assert.equal(session?.session_id, "sess-1");
      parts = listParts(reopened, "planner");
      assert.equal(parts.length, 2);
      assert.match(parts[0]?.handoff ?? "", /收尾任务/);

      // ensureBotSession is idempotent: it never resets counters.
      const ensured = ensureBotSession(reopened, {
        botId: "planner",
        sessionId: "sess-1",
        now: 4000,
      });
      assert.equal(ensured.part, 2);
      assert.equal(ensured.epoch, 4);
      assert.equal(listParts(reopened, "planner").length, 2);

      const advanced = tmp.memory.advanceBotSessionPart({
        reason: "manual",
        handoff: "manual handoff text",
        now: 5000,
      });
      assert.equal(advanced.session.part, 3);
      assert.equal(advanced.session.epoch, 5);
      assert.equal(advanced.closedPart.part, 2);
      assert.equal(advanced.closedPart.handoff, "manual handoff text");
      assert.equal(advanced.newPart.part, 3);
      assert.equal(getPart(reopened, "planner", 3)?.part, 3);
    } finally {
      db?.close();
      reopened?.close();
      tmp.cleanup();
    }
  });

  it("migrates a PR-1 era database idempotently (tables added, reopen safe)", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-memory-legacy-"));
    const dbPath = join(root, "events.sqlite");
    try {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE events (
          id INTEGER PRIMARY KEY, ts TEXT NOT NULL, scope TEXT NOT NULL,
          workspace_id TEXT, bot_id TEXT, session_id TEXT,
          actor TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
        INSERT INTO events (ts, scope, bot_id, actor, kind, content)
        VALUES ('2026-01-01T00:00:00Z', 'bot', 'planner', 'user', 'message', 'legacy event');
      `);
      legacy.close();

      const first = openDatabase(dbPath);
      try {
        const tables = first
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('bot_sessions', 'parts') ORDER BY name")
          .all() as Array<{ name: string }>;
        assert.deepEqual(tables.map((t) => t.name), ["bot_sessions", "parts"]);
        const ensured = ensureBotSession(first, {
          botId: "planner",
          sessionId: "s1",
          now: 1000,
        });
        assert.equal(ensured.part, 1);
        assert.equal(ensured.epoch, 1);
      } finally {
        first.close();
      }

      // Reopening with the new schema (directly and via openMemory) keeps rows.
      const second = openDatabase(dbPath);
      try {
        assert.equal(getBotSession(second, "planner")?.part, 1);
        assert.equal(listParts(second, "planner").length, 1);
      } finally {
        second.close();
      }

      const memory = openMemory({ botId: "planner", root });
      try {
        assert.equal(memory.getEvent(1)?.content, "legacy event");
        assert.equal(memory.getBotSession()?.part, 1);
        const ensured = memory.ensureBotSession("s1");
        assert.equal(ensured.part, 1);
        assert.equal(ensured.epoch, 1);
      } finally {
        memory.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
