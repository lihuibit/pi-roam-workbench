// PR #14 §4.2/§4.4/§4.5 + §5 tests: unified context occupancy with
// the selected model's real window and post-rollover reset;
// handoff packs are never captured as user messages; part-1
// start_entry backfill from the worker; direct `beforeTool`
// prohibition coverage (force push, protected-branch push/commit,
// protected paths, read-only passes).

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Message } from "../host.ts";
import { BotWorker, extractCapturableEvents } from "../worker.ts";
import {
  FakeConversation,
  FakeHarness,
  createTempWorkbench,
  openSeedMemory,
  writeBotFile,
  type TempWorkbench,
} from "./helpers.ts";

const TRANSCRIPT: Message[] = [
  { role: "system", content: "You are Planner.", timestamp: 1 },
  { role: "user", content: "继续做端口镜像方案", timestamp: 2 },
];

async function setupBot(tmp: TempWorkbench, botId = "planner"): Promise<{ sessionId: string }> {
  tmp.server.store.registerBot({ botId, name: botId, workspaceId: "ws-a" });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  return { sessionId: bot.sessionId };
}

function makeWorker(tmp: TempWorkbench, sessionId: string, conversation: FakeConversation): BotWorker {
  return new BotWorker({
    sessionId,
    bridge: tmp.server,
    harness: new FakeHarness(conversation),
    pendingPollMs: 0,
  });
}

function toolHandlers(worker: BotWorker) {
  return worker.extension().hooks?.find((entry) => entry.task === "pi.tool")?.handlers as {
    beforeTool: (
      call: { id: string; name: string; arguments: Record<string, unknown> },
      api: { conversationId: string; now: () => number },
      context: object,
    ) => Promise<{ block?: string } | undefined>;
  };
}

describe("PR #14 §4.2 unified occupancy + real model window", () => {
  it("botHeader prefers the selected model's real contextWindow (960K) over stale reports", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      tmp.fakeHost.modelInfoBySession.set(sessionId, {
        choice: { provider: "workbuddy", model: "Hy4.1 flash" },
        contextWindow: 960_000,
      });
      await tmp.server.reportContextUsage(sessionId, { contextTokens: 96_000, windowTokens: 128_000 });
      const header = await tmp.server.botHeader(sessionId);
      assert.equal(header.windowTokens, 960_000, "host-selected model window wins");
      assert.equal(header.contextTokens, 96_000);
      assert.equal(header.percent, 10);
    } finally {
      tmp.cleanup();
    }
  });

  it("falls back worker window → configured window → 128K steward default only", async () => {
    const tmp = createTempWorkbench({ contextWindowTokens: 555_000 });
    try {
      const { sessionId } = await setupBot(tmp);
      await tmp.server.reportContextUsage(sessionId, { contextTokens: 50_000, windowTokens: 200_000 });
      let header = await tmp.server.botHeader(sessionId);
      assert.equal(header.windowTokens, 200_000, "worker-reported window beats configured");
      // A token-only report leaves the stored window intact.
      await tmp.server.reportContextUsage(sessionId, { contextTokens: 60_000 });
      header = await tmp.server.botHeader(sessionId);
      assert.equal(header.windowTokens, 200_000);
    } finally {
      tmp.cleanup();
    }

    const tmp2 = createTempWorkbench({ contextWindowTokens: 555_000 });
    try {
      const { sessionId } = await setupBot(tmp2);
      await tmp2.server.reportContextUsage(sessionId, { contextTokens: 50_000 });
      const header = await tmp2.server.botHeader(sessionId);
      assert.equal(header.windowTokens, 555_000, "configured window when nothing else names one");
    } finally {
      tmp2.cleanup();
    }

    const tmp3 = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp3);
      await tmp3.server.reportContextUsage(sessionId, { contextTokens: 50_000 });
      const header = await tmp3.server.botHeader(sessionId);
      assert.equal(header.windowTokens, 128_000, "steward default only when the model declares no window");
    } finally {
      tmp3.cleanup();
    }
  });

  it("immediately after rollover the header shows the NEW part's size, never the old part's count", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      await tmp.server.reportContextUsage(sessionId, { contextTokens: 480_000, windowTokens: 960_000 });
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);
      tmp.server.requestBotRollover("planner", "manual");
      assert.equal(await worker.pollPendingRollover(), true, "idle manual rollover executed");
      assert.equal(conversation.resetCalls.length, 1);
      const header = await tmp.server.botHeader(sessionId);
      assert.equal(header.part, 2);
      assert.ok(
        header.contextTokens !== null && header.contextTokens > 0 && header.contextTokens < 480_000,
        `new-part occupancy replaces the old count (got ${header.contextTokens})`,
      );
      assert.equal(header.windowTokens, 960_000);

      // §4.3 at plugin level: the closed part's recorded reason is a
      // plain manual rollover, never "mid-turn".
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const closed = seed.listParts(10).find((part) => part.part === 1);
        assert.match(closed?.reason ?? "", /manual rollover/i);
        assert.ok(!/mid-turn/.test(closed?.reason ?? ""), `reason must not claim mid-turn: ${closed?.reason}`);
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #14 §4.4 handoff packs are not user messages", () => {
  const HANDOFF = "[Handoff · part 2 · epoch 2]\n（这是上一段留下的交接记录）HANDOFFTOKENZZ 当前目标是端口镜像";

  it("extractCapturableEvents skips handoff packs, keeps real user messages", () => {
    const events = extractCapturableEvents(
      [
        { role: "user", content: HANDOFF, timestamp: 10 },
        { role: "user", content: "真实用户消息 zzreal", timestamp: 11 },
        { role: "assistant", content: [{ type: "text", text: "收到" }], timestamp: 12 },
      ],
      "sess-1",
    );
    assert.ok(!events.some((e) => e.content.includes("HANDOFFTOKENZZ")), "handoff never captured");
    assert.ok(events.some((e) => e.actor === "user" && e.content.includes("zzreal")));
    assert.ok(events.some((e) => e.actor === "bot" && e.content.includes("收到")));
  });

  it("worker capture writes no user event for the handoff; the system rollover record stays separate", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);
      await worker.captureMessages([
        { role: "system", content: "sys", timestamp: 1 },
        { role: "user", content: HANDOFF, timestamp: 2 },
        { role: "user", content: "真实消息 zzafterhandoff", timestamp: 3 },
      ]);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const recent = seed.listRecentEvents(20);
        assert.ok(!recent.some((e) => e.actor === "user" && e.content.includes("HANDOFFTOKENZZ")));
        assert.ok(recent.some((e) => e.actor === "user" && e.content.includes("zzafterhandoff")));
        const hits = seed.memory_search({ query: "HANDOFFTOKENZZ" });
        assert.equal(hits.length, 0, "memory search never treats handoff text as user speech");
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #14 §4.5 part-1 start_entry backfill", () => {
  it("worker backfills part 1's start_entry on first readable entries, first write wins", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        assert.equal(seed.getPart(1)?.start_entry, null, "no anchor exists at session creation");
      } finally {
        seed.close();
      }
      const conversation = new FakeConversation(sessionId, TRANSCRIPT);
      const worker = makeWorker(tmp, sessionId, conversation);
      await worker.captureMessages([
        { role: "system", content: "sys", timestamp: 111 },
        { role: "user", content: "第一条消息 zzpart1start", timestamp: 112 },
      ]);
      const seed2 = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        assert.equal(seed2.getPart(1)?.start_entry, "ts:111");
      } finally {
        seed2.close();
      }
      // A later capture with a different first anchor never overwrites.
      await worker.captureMessages([{ role: "system", content: "sys2", timestamp: 999 }]);
      const seed3 = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        assert.equal(seed3.getPart(1)?.start_entry, "ts:111");
      } finally {
        seed3.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #14 §5 beforeTool prohibition enforcement (direct)", () => {
  it("blocks force push, protected-branch push/commit, protected paths; allows read-only and safe calls", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      writeBotFile(
        tmp.dataDir,
        "planner",
        "conventions.md",
        "- 不要 force push\n- 不要直接推送到 main\n- 不要直接提交到 main/master\n- 不要修改 /srv/protected/ 目录\n",
      );
      const gitDir = join(tmp.projectDir, ".git");
      mkdirSync(gitDir, { recursive: true });
      const handlers = toolHandlers(makeWorker(tmp, sessionId, new FakeConversation(sessionId, TRANSCRIPT)));
      const api = { conversationId: sessionId, now: () => 0 };
      const call = (name: string, args: Record<string, unknown>) =>
        handlers.beforeTool({ id: "c", name, arguments: args }, api, {});

      // Force push (flag and bundled short flag).
      assert.match((await call("bash", { command: "git push --force origin main" }))?.block ?? "", /force push/);
      assert.match((await call("bash", { command: "git push -f origin main" }))?.block ?? "", /force/);

      // Direct push to a protected branch.
      const pushMain = await call("bash", { command: "git push origin main" });
      assert.match(pushMain?.block ?? "", /protected branch main|不要直接推送到 main/);

      // Direct commit on protected HEAD branch; feature branch passes.
      writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
      const commitMain = await call("bash", { command: "git commit -am wip" });
      assert.match(commitMain?.block ?? "", /protected branch main|不要直接提交到 main/);
      writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/feat/login\n", "utf8");
      assert.equal(await call("bash", { command: "git commit -am wip" }), undefined, "feature-branch commit allowed");
      assert.equal(await call("bash", { command: "git push origin feat/login" }), undefined, "feature push allowed");

      // Protected-path writes blocked; free paths allowed.
      const writeProtected = await call("write", { path: "/srv/protected/x.ts", content: "x" });
      assert.match(writeProtected?.block ?? "", /protected|不要修改/);
      assert.equal(await call("write", { path: "/srv/free/x.ts", content: "x" }), undefined);

      // Read-only commands/tools are never false-positived.
      assert.equal(await call("bash", { command: "git status" }), undefined);
      assert.equal(await call("read", { path: "/srv/protected/x.ts" }), undefined);
      assert.equal(await call("memory_search", { query: "force push" }), undefined);
      assert.equal(await call("bash", { command: "cat /srv/protected/x.ts" }), undefined);
    } finally {
      tmp.cleanup();
    }
  });

  it("no production backdoor: every gate above ran through the same server bridge (audit event written)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId } = await setupBot(tmp);
      writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 不要 force push\n");
      const handlers = toolHandlers(makeWorker(tmp, sessionId, new FakeConversation(sessionId, TRANSCRIPT)));
      const blocked = await handlers.beforeTool(
        { id: "c1", name: "bash", arguments: { command: "git push --force origin main" } },
        { conversationId: sessionId, now: () => 0 },
        {},
      );
      assert.ok(blocked?.block, "hook-level block fired");
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const audit = seed.listRecentEvents(10).find((e) => e.kind === "tool_prohibition_blocked");
        assert.ok(audit, "blocked call left its audit event (the hook really ran)");
        assert.match(audit.content, /force push/);
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});
