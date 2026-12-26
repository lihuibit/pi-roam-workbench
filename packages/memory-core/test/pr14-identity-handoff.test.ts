// PR #14 memory-core tests: §3 identity built-in-tools guidance,
// §4.1 sender-tag stripping in human-facing text, §4.3 idle manual
// rollover is never logged as mid-turn, §4.5 part-1 start_entry
// backfill, and §4.2 rollover occupancy reset.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  advancePart,
  buildCheckpointGuidance,
  buildHandoffPack,
  buildIdentityBlock,
  deterministicSegmentSummary,
  deterministicSegmentTitle,
  ensureBotSession,
  getPart,
  openDatabase,
  updateBotSessionContextUsage,
  recordPartStartEntry,
  setPendingRollover,
  stripSenderTags,
  SessionSteward,
  type EventRecord,
} from "../src/index.ts";

const SENDER = `<sender kind="person" person="u1" name="Ubuntu"/>`;

function event(partial: Partial<EventRecord>): EventRecord {
  return {
    id: 1,
    ts: "2026-12-26T00:00:00.000Z",
    scope: "bot",
    workspace_id: "ws-a",
    bot_id: "planner",
    session_id: "sess-1",
    actor: "user",
    kind: "message",
    content: "",
    meta_json: "{}",
    ...partial,
  };
}

describe("PR #14 §3 identity block guides the model to built-in tools", () => {
  it("lists update_bot_profile/memory/delegation tools and forbids filesystem search for profile", () => {
    const block = buildIdentityBlock({
      botId: "planner",
      name: "Planner",
      profile: "负责派活",
      workspaceId: "ws-a",
      workspaceName: "tavi-e2e-ws",
      workspaceDir: "/tmp/tavi-e2e-ws",
    });
    assert.match(block, /update_bot_profile/);
    assert.match(block, /change this Bot's name or profile\/bio/);
    assert.match(block, /updates the profile only — never conventions/);
    assert.match(block, /memory_bookmark/);
    assert.match(block, /only when the user explicitly asks/);
    assert.match(block, /does not modify `conventions\.md`/);
    assert.match(block, /memory_search/);
    assert.match(block, /memory_read/);
    assert.match(block, /memory_episodes/);
    assert.match(block, /memory_query/);
    assert.match(block, /delegate_to_agent/);
    assert.match(block, /check_delegation/);
    assert.match(block, /cancel_delegation/);
    assert.match(block, /Do NOT search the filesystem for Bot configuration/);
    assert.match(block, /never edit `conventions\.md`/);
    // The bound workspace is stated plainly, distinct from Global.
    assert.match(block, /tavi-e2e-ws/);
    assert.match(block, /\/tmp\/tavi-e2e-ws/);
    assert.match(block, /not the host session's "Global" location/);
  });

  it("never offers a conventions-writing tool", () => {
    const block = buildIdentityBlock({ name: "Planner", profile: "" });
    assert.ok(!/edit_conventions|write_conventions|save_conventions|update_conventions/.test(block));
  });
});

describe("PR #14 §4.1 sender-tag stripping", () => {
  it("stripSenderTags removes repeated leading tags only", () => {
    assert.equal(stripSenderTags(`${SENDER}你好`), "你好");
    assert.equal(stripSenderTags(`  ${SENDER}${SENDER} hi`), "hi");
    assert.equal(stripSenderTags("你好"), "你好");
    assert.equal(stripSenderTags(`正文 ${SENDER} 在中间`), `正文 ${SENDER} 在中间`);
  });

  it("deterministic segment title/summary strip tags while raw content stays untouched", () => {
    const events = [
      event({ id: 7, content: `${SENDER}请把你的简介更新为新简介`, actor: "user" }),
      event({ id: 8, content: "好的，我来更新。", actor: "bot" }),
    ];
    const title = deterministicSegmentTitle(events);
    assert.ok(!title.includes("<sender"), `title leaked the tag: ${title}`);
    assert.match(title, /请把你的简介更新为新简介/);
    const summary = deterministicSegmentSummary(events);
    assert.ok(!summary.includes("<sender"), `summary leaked the tag: ${summary}`);
    // PR #18 §4: Chinese conversations get the localized fallback labels.
    assert.match(summary, /用户首条：请把你的简介更新为新简介/);
    // The stored event itself is never rewritten by display helpers.
    assert.ok(events[0]?.content.startsWith("<sender"));
  });

  it("handoff pack + checkpoint narratives strip tags from goal/decisions/items", () => {
    const pack = buildHandoffPack({
      part: 2,
      currentGoal: `${SENDER}完成端口镜像方案`,
      keyDecisions: [{ text: `${SENDER}采用镜像直连`, eventId: 9 }],
      constraints: [`${SENDER}不要改约定`],
      openItems: [`${SENDER}等执行 Agent 回报`],
      nextStep: `${SENDER}继续验收`,
    });
    assert.ok(!pack.text.includes("<sender"), `handoff leaked the tag:\n${pack.text}`);
    assert.match(pack.text, /完成端口镜像方案/);
    assert.match(pack.text, /采用镜像直连/);
    const checkpoint = buildCheckpointGuidance({
      currentGoal: `${SENDER}完成端口镜像方案`,
      openItems: [`${SENDER}等执行 Agent 回报`],
      nextStep: `${SENDER}继续验收`,
    });
    assert.ok(!checkpoint.includes("<sender"), `checkpoint leaked the tag:\n${checkpoint}`);
  });
});

describe("PR #14 §4.3 pending rollover reasons", () => {
  it("an idle manual rollover (persisted 'manual') is NOT logged as mid-turn", async () => {
    const db = openDatabase(":memory:");
    try {
      ensureBotSession(db, { botId: "planner", sessionId: "sess-1", now: 1000 });
      setPendingRollover(db, "planner", "manual", 2000);
      const steward = new SessionSteward({ db, botId: "planner", now: () => 3000 });
      const decision = await steward.decide({
        contextTokens: 10,
        botId: "planner",
        sessionId: "sess-1",
        turnInProgress: false,
        now: 3000,
      });
      assert.equal(decision.action, "switch");
      assert.equal(decision.source, "pending-rollover");
      assert.match(decision.reason, /Pending manual rollover/);
      assert.ok(!/mid-turn/.test(decision.reason), `idle manual rollover mislabeled: ${decision.reason}`);
    } finally {
      db.close();
    }
  });

  it("a trigger deferral (idle_boundary) names its trigger, not mid-turn", async () => {
    const db = openDatabase(":memory:");
    try {
      ensureBotSession(db, { botId: "planner", sessionId: "sess-1", now: 1000 });
      setPendingRollover(db, "planner", "idle_boundary", 2000);
      const steward = new SessionSteward({ db, botId: "planner", now: () => 3000 });
      const decision = await steward.decide({
        contextTokens: 10,
        botId: "planner",
        sessionId: "sess-1",
        turnInProgress: false,
        now: 3000,
      });
      assert.match(decision.reason, /Pending rollover \(idle_boundary\)/);
      assert.ok(!/mid-turn/.test(decision.reason));
    } finally {
      db.close();
    }
  });

  it("a genuine mid-turn manual switch (persisted '1') keeps the mid-turn reason", async () => {
    const db = openDatabase(":memory:");
    try {
      ensureBotSession(db, { botId: "planner", sessionId: "sess-1", now: 1000 });
      setPendingRollover(db, "planner", "1", 2000);
      const steward = new SessionSteward({ db, botId: "planner", now: () => 3000 });
      const decision = await steward.decide({
        contextTokens: 10,
        botId: "planner",
        sessionId: "sess-1",
        turnInProgress: false,
        now: 3000,
      });
      assert.match(decision.reason, /mid-turn manual switch/);
    } finally {
      db.close();
    }
  });
});

describe("PR #14 §4.2/§4.5 parts bookkeeping", () => {
  it("advancePart resets last_context_tokens to the new part base (no stale occupancy)", () => {
    const db = openDatabase(":memory:");
    try {
      ensureBotSession(db, { botId: "planner", sessionId: "sess-1", now: 1000 });
      updateBotSessionContextUsage(db, "planner", { contextTokens: 480_000, windowTokens: 960_000 });
      const { session } = advancePart(db, "planner", {
        reason: "manual",
        baseTokens: 1_234,
        startEntry: "ts:99",
        now: 2000,
      });
      assert.equal(session.part, 2);
      assert.equal(session.base_tokens, 1_234);
      assert.equal(session.last_context_tokens, 1_234, "new part starts at its measured base, never the old part's count");
      assert.equal(session.last_context_window_tokens, 960_000, "model window survives rollover");
      assert.equal(getPart(db, "planner", 2)?.start_entry, "ts:99");
    } finally {
      db.close();
    }
  });

  it("recordPartStartEntry backfills part 1 once (first write wins)", () => {
    const db = openDatabase(":memory:");
    try {
      ensureBotSession(db, { botId: "planner", sessionId: "sess-1", now: 1000 });
      assert.equal(getPart(db, "planner", 1)?.start_entry, null);
      const first = recordPartStartEntry(db, "planner", "entry-1", 2000);
      assert.equal(first?.start_entry, "entry-1");
      const second = recordPartStartEntry(db, "planner", "entry-other", 3000);
      assert.equal(second?.start_entry, "entry-1", "an existing anchor is never overwritten");
      assert.throws(() => recordPartStartEntry(db, "planner", "  "), /non-empty/);
    } finally {
      db.close();
    }
  });

  it("ensureBotSession backfills a still-empty start_entry without touching a recorded one", () => {
    const db = openDatabase(":memory:");
    try {
      ensureBotSession(db, { botId: "planner", sessionId: "sess-1", now: 1000 });
      ensureBotSession(db, { botId: "planner", sessionId: "sess-1", now: 2000, startEntry: "entry-late" });
      assert.equal(getPart(db, "planner", 1)?.start_entry, "entry-late");
      ensureBotSession(db, { botId: "planner", sessionId: "sess-1", now: 3000, startEntry: "entry-nope" });
      assert.equal(getPart(db, "planner", 1)?.start_entry, "entry-late");
    } finally {
      db.close();
    }
  });
});
