// PR-12 memory-core tests: idempotent event capture (dedupe keys +
// redaction), ordinary-chat segmentation (model + deterministic
// fallback, idle gate, title-list refresh), reflection proposals &
// conflicts with the user-only approval path, skipped/failed
// reflection atomicity, pending counts, and the cognition lock.

import assert from "node:assert/strict";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  openMemory,
  type ReflectionModelInput,
} from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

describe("PR-12 capture idempotency + redaction", () => {
  it("appends the same dedupe key exactly once, across reopen", () => {
    const tmp = createTempMemory();
    try {
      const first = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "端口镜像方案先看对比 zzuniq12",
        dedupeKey: "msg:sess-1:user:100:abc123",
      });
      const again = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "端口镜像方案先看对比 zzuniq12",
        dedupeKey: "msg:sess-1:user:100:abc123",
      });
      assert.equal(again.id, first.id, "same dedupe key returns the existing row");
      const other = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "端口镜像方案先看对比 zzuniq12",
        dedupeKey: "msg:sess-1:user:101:abc124",
      });
      assert.notEqual(other.id, first.id);
      // Meta-carried keys dedupe too.
      const metaFirst = tmp.memory.append({
        actor: "bot",
        kind: "tool_result",
        content: "tool output zzuniq12",
        meta: { dedupeKey: "toolresult:call-1" },
      });
      const metaAgain = tmp.memory.append({
        actor: "bot",
        kind: "tool_result",
        content: "tool output zzuniq12 again",
        meta: { dedupeKey: "toolresult:call-1" },
      });
      assert.equal(metaAgain.id, metaFirst.id);
      tmp.memory.close();
      const reopened = openMemory({ botId: "planner", root: tmp.root });
      try {
        const afterReopen = reopened.append({
          actor: "user",
          kind: "message",
          content: "端口镜像方案先看对比 zzuniq12",
          dedupeKey: "msg:sess-1:user:100:abc123",
        });
        assert.equal(afterReopen.id, first.id, "dedupe survives a restart");
      } finally {
        reopened.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("never stores secret-looking text verbatim through capture", () => {
    const tmp = createTempMemory();
    try {
      const secret = "ghp_1234567890abcdefghij1234567890abcd";
      const event = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: `token 是 ${secret} 请记住别外传 zzredact12`,
        dedupeKey: "msg:sess-9:user:1:redact",
      });
      assert.ok(!event.content.includes(secret), "token is redacted before write");
      assert.match(event.content, /REDACTED/);
      const hits = tmp.memory.memory_search({ query: secret.slice(0, 12) });
      assert.ok(!hits.some((hit) => hit.snippet.includes(secret)), "search cannot recover the secret");
      const passworded = tmp.memory.append({
        actor: "bot",
        kind: "tool_call",
        content: "run deploy --password=hunter2secret-value",
        dedupeKey: "toolcall:deploy-1",
      });
      assert.ok(!passworded.content.includes("hunter2secret-value"));
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-12 chat segmentation", () => {
  it("segments unsegmented chat deterministically without a model, idempotently", async () => {
    const tmp = createTempMemory();
    try {
      const u1 = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "我们来讨论端口镜像的验收口径",
        sessionId: "sess-main",
        ts: "2026-12-25T00:00:00.000Z",
      });
      const b1 = tmp.memory.append({
        actor: "bot",
        kind: "message",
        content: "先对比两种镜像方案，我整理三条检查",
        sessionId: "sess-main",
        ts: "2026-12-25T00:01:00.000Z",
      });
      const t1 = tmp.memory.append({
        actor: "bot",
        kind: "tool_call",
        content: "memory_search {\"query\":\"端口镜像\"}",
        sessionId: "sess-main",
        ts: "2026-12-25T00:01:30.000Z",
        meta: { toolName: "memory_search", toolCallId: "call-9" },
      });
      void t1;

      const result = await tmp.memory.segmentChat({
        force: true,
        nowMs: Date.parse("2026-12-25T01:00:00.000Z"),
      });
      assert.equal(result.episodes.length, 1);
      const episode = result.episodes[0];
      assert.equal(episode?.kind, "chat_segment");
      assert.equal(episode?.start_event_id, u1.id);
      assert.equal(episode?.end_event_id, t1.id);
      assert.match(episode?.title ?? "", /端口镜像/);
      assert.match(episode?.summary ?? "", /memory_search/);
      assert.match(episode?.summary ?? "", /events 1-3/);
      assert.equal(result.eventsSegmented, 3);

      const again = await tmp.memory.segmentChat({
        force: true,
        nowMs: Date.parse("2026-12-25T02:00:00.000Z"),
      });
      assert.equal(again.episodes.length, 0, "covered events are never re-segmented");
      assert.equal(again.skipped, true);
      void b1;

      // The segment appears in the Bot-visible episode list/search.
      const listed = tmp.memory.memory_episodes({});
      assert.ok(listed.some((card) => card.id === episode?.id));
      const timeline = tmp.memory.episodeTimeline();
      assert.equal(timeline[0]?.id, episode?.id);
      const events = tmp.memory.episodeEvents(episode!.id);
      assert.deepEqual(events?.map((e) => e.id), [u1.id, b1.id, t1.id]);
    } finally {
      tmp.cleanup();
    }
  });

  it("honors the idle gate unless forced", async () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "刚刚说的话还在热乎 zzidle12",
        ts: "2026-12-25T00:00:00.000Z",
      });
      const recent = await tmp.memory.segmentChat({
        idleThresholdMs: 10 * 60 * 1000,
        nowMs: Date.parse("2026-12-25T00:05:00.000Z"),
      });
      assert.equal(recent.episodes.length, 0, "not idle yet: no segmentation");
      assert.equal(recent.skipped, true);
      const forced = await tmp.memory.segmentChat({
        force: true,
        idleThresholdMs: 10 * 60 * 1000,
        nowMs: Date.parse("2026-12-25T00:05:00.000Z"),
      });
      assert.equal(forced.episodes.length, 1, "manual force segments immediately");
    } finally {
      tmp.cleanup();
    }
  });

  it("prefers the segment model, and falls back deterministically when it fails", async () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "第一段对话内容 zzsegother12",
        sessionId: "sess-a",
        ts: "2026-12-25T00:00:00.000Z",
      });
      const modeled = await tmp.memory.segmentChat({
        force: true,
        sessionId: "sess-a",
        modelCaller: async () => ({ title: "模型标题", summary: "模型摘要正文" }),
      });
      assert.equal(modeled.episodes[0]?.title, "模型标题");
      assert.equal(modeled.episodes[0]?.summary, "模型摘要正文");

      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "第二段对话内容，模型会挂掉 zzsegother12",
        sessionId: "sess-b",
        ts: "2026-12-25T00:10:00.000Z",
      });
      const fallback = await tmp.memory.segmentChat({
        force: true,
        sessionId: "sess-b",
        modelCaller: async () => {
          throw new Error("model exploded");
        },
      });
      assert.equal(fallback.episodes.length, 1, "a failing model never drops the segment");
      assert.match(fallback.episodes[0]?.summary ?? "", /第二段/);
      assert.equal(fallback.episodes[0]?.session_id, "sess-b");
    } finally {
      tmp.cleanup();
    }
  });

  it("makes a freshly segmented episode visible in the next render's title list", async () => {
    const tmp = createTempMemory();
    try {
      const before = tmp.memory.render(1);
      assert.doesNotMatch(before.epochSnapshot, /新鲜出炉的标题/);
      tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "新鲜出炉的标题在这里出现",
        ts: "2026-12-25T00:00:00.000Z",
      });
      await tmp.memory.segmentChat({ force: true });
      const after = tmp.memory.render(1);
      assert.match(after.epochSnapshot, /新鲜出炉的标题/, "same-epoch render sees the new segment title");
      assert.match(after.epochSnapshot, /Recent segments/);
      void before;
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-12 reflection proposals, conflicts, approval path", () => {
  it("records proposals/conflicts with validated evidence and layer, scope stays bot", async () => {
    const tmp = createTempMemory({ workspaceId: "ws-a" });
    try {
      const anchor = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "种子事件 zzproposal12",
        ts: "2026-12-25T00:00:00.000Z",
      });
      const bookmark = tmp.memory.append({
        actor: "bot",
        kind: "bookmark",
        content: "不要 force push，也不要直推 master",
        meta: { eventId: anchor.id },
      });
      const other = tmp.memory.append({
        actor: "bot",
        kind: "bookmark",
        content: "汇报先说结论 zzproposal12",
        meta: { eventId: anchor.id },
      });
      tmp.memory.rewriteCognition(`# 认知\n\n- 种子 [#e${anchor.id}]\n`);

      let seenInput: ReflectionModelInput | undefined;
      const result = await tmp.memory.reflect(async (input) => {
        seenInput = input;
        return {
          cognition: `# 认知\n\n- 种子 [#e${anchor.id}]\n`,
          pendingChecks: [
            {
              type: "proposal",
              suggestedLayer: "workspace",
              suggestedText: "不要 force push，也不要直推 master。",
              suspicion: "用户明确的硬规矩书签",
              evidenceEventIds: [bookmark.id, 999999],
            },
            {
              type: "proposal",
              suggestedLayer: "nonsense" as never,
              suggestedText: "汇报先说结论，再给文件和测试结果。",
              evidenceEventIds: [other.id],
            },
            {
              type: "conflict",
              conventionEventId: anchor.id,
              conventionExcerpt: "方案没确认前不要派 Agent",
              suspicion: "最近两次都直接放行，可能只针对小修复",
              evidenceEventIds: [anchor.id],
            },
          ],
        };
      });
      assert.equal(result.status, "updated");
      assert.equal(seenInput?.bookmarks.length, 2, "bookmarks ride along as their own input slice");
      assert.equal(result.pendingChecks.length, 3);
      const [p1, p2, conflict] = result.pendingChecks;
      assert.equal(p1?.type, "proposal");
      assert.equal(p1?.suggestedLayer, "workspace");
      assert.equal(p1?.suggestedText, "不要 force push，也不要直推 master。");
      assert.equal(p1?.scope, "bot", "proposal provenance stays bot-scoped (QA3)");
      assert.deepEqual(p1?.evidenceEventIds, [bookmark.id], "dangling evidence is dropped");
      assert.equal(p2?.suggestedLayer, "bot", "an invalid suggested layer defaults to bot");
      // PR #18 §4: this delta is Chinese, so the default proposal
      // suspicion is the localized wording.
      assert.equal(p2?.suspicion, "硬规矩书签，建议写入约定，等待用户确认。");
      assert.equal(conflict?.type, "conflict");
      assert.equal(conflict?.suggestedLayer, null);

      // Nothing reached a conventions file yet.
      assert.equal(tmp.memory.readLayeredConventions().workspace, "");
      assert.equal(tmp.memory.readLayeredConventions().bot, "");

      // Approve the workspace proposal (tweaked text): only now does
      // the layer file gain the line, with its anchor.
      const approved = tmp.memory.approvePendingCheck(p1!.id, {
        layer: "workspace",
        text: "不要 force push，也不要直推 master（本工作区）",
      });
      assert.equal(approved.appended, true);
      assert.equal(approved.check.status, "confirmed");
      const workspaceText = tmp.memory.readLayeredConventions().workspace;
      assert.match(workspaceText, new RegExp(`- \\[#e${bookmark.id}\\] 不要 force push`));
      assert.match(workspaceText, /本工作区/);

      // Re-approval is an idempotent no-op, never a duplicate line.
      const reapproved = tmp.memory.approvePendingCheck(p1!.id);
      assert.equal(reapproved.appended, false);
      assert.equal(
        tmp.memory.readLayeredConventions().workspace.split("\n").filter((l) => l.includes("force push")).length,
        1,
      );

      // Approving the conflict settles it without writing anything.
      const conflictDone = tmp.memory.approvePendingCheck(conflict!.id);
      assert.equal(conflictDone.appended, false);
      assert.equal(conflictDone.check.status, "confirmed");

      // Dismissal settles without touching conventions; a dismissed
      // check can no longer be approved, a confirmed one not dismissed.
      const dismissed = tmp.memory.dismissPendingCheck(p2!.id);
      assert.equal(dismissed.status, "dismissed");
      assert.ok(dismissed.resolvedAt);
      assert.throws(() => tmp.memory.approvePendingCheck(p2!.id), /dismissed/);
      assert.throws(() => tmp.memory.dismissPendingCheck(p1!.id), /already confirmed/);
      assert.throws(() => tmp.memory.approvePendingCheck("pc_nope"), /Unknown pending check/);
      assert.equal(tmp.memory.readLayeredConventions().bot, "", "dismissal wrote nothing");
    } finally {
      tmp.cleanup();
    }
  });

  it("addLayerConvention appends per layer with one canonical anchor and dedupes", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.addLayerConvention("global", "- [#e7] 全局红线原话", 7);
      const again = tmp.memory.addLayerConvention("global", "全局红线原话", 7);
      assert.equal(again.split("\n").filter((l) => l.includes("全局红线")).length, 1);
      assert.match(tmp.memory.readLayeredConventions().global, /- \[#e7\] 全局红线原话/);
      tmp.memory.addLayerConvention("bot", "本 Bot 的规矩", 8);
      assert.match(tmp.memory.readLayeredConventions().bot, /- \[#e8\] 本 Bot 的规矩/);
      assert.throws(() => tmp.memory.addLayerConvention("workspace" as never, "x"), /not configured|Workspace conventions/);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-12 reflection skipped/failed atomicity + pending counts", () => {
  it("records skipped (never throws, never advances) with no model caller and with a null reply", async () => {
    const tmp = createTempMemory();
    try {
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "待整理事件 zzskip12" });
      const noCaller = await tmp.memory.reflect();
      assert.equal(noCaller.status, "skipped");
      assert.equal(noCaller.modelCalled, false);
      assert.equal(tmp.memory.getReflectionState().last_event_id, 0);
      assert.equal(tmp.memory.getReflectionState().status, "skipped");
      assert.match(tmp.memory.getReflectionState().reason, /No reflection model/);

      const nullReply = await tmp.memory.reflect(async () => null);
      assert.equal(nullReply.status, "skipped");
      assert.equal(tmp.memory.getReflectionState().last_event_id, 0);
      void e1;
    } finally {
      tmp.cleanup();
    }
  });

  it("records failed with the reason and leaves the cursor untouched when the model throws", async () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({ actor: "user", kind: "message", content: "会失败的整理 zzfail12" });
      await assert.rejects(
        () => tmp.memory.reflect(async () => {
          throw new Error("provider exploded zzfail12");
        }),
        /provider exploded/,
      );
      const state = tmp.memory.getReflectionState();
      assert.equal(state.status, "failed");
      assert.match(state.reason, /provider exploded/);
      assert.equal(state.last_event_id, 0, "cursor did not move");
      assert.equal(tmp.memory.readCognition(), "", "cognition untouched");
    } finally {
      tmp.cleanup();
    }
  });

  it("counts pending events/bookmarks/episodes behind the cursor and clears them on success", async () => {
    const tmp = createTempMemory();
    try {
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "计数事件一 zzcount12" });
      tmp.memory.append({ actor: "bot", kind: "bookmark", content: "计数书签 zzcount12" });
      await tmp.memory.segmentChat({ force: true });
      let counts = tmp.memory.reflectionPendingCounts();
      assert.equal(counts.events, 2);
      assert.equal(counts.bookmarks, 1);
      assert.equal(counts.episodes, 1, "the fresh chat_segment is pending reflection input");

      const result = await tmp.memory.reflect(async () => `# 认知\n\n- 条目 [#e${e1.id}]\n`);
      assert.equal(result.status, "updated");
      counts = tmp.memory.reflectionPendingCounts();
      assert.deepEqual(counts, { events: 0, bookmarks: 0, episodes: 0 });
      const state = tmp.memory.getReflectionState();
      assert.equal(state.status, "succeeded");
      assert.ok(state.last_run_at.length > 0);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR-12 cognition lock + manual save", () => {
  it("refuses a rewrite while a fresh lock is held, and steals a stale one", () => {
    const tmp = createTempMemory({ cognitionLockTimeoutMs: 60 });
    try {
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "锁测试事件 zzlock12" });
      tmp.memory.rewriteCognition(`# 认知\n\n- v1 [#e${e1.id}]\n`);
      const lockPath = join(tmp.memory.files.dataDir, "cognition.lock");
      writeFileSync(lockPath, "99999 someone-else\n", "utf8");
      assert.throws(
        () => tmp.memory.rewriteCognition(`# 认知\n\n- v2 [#e${e1.id}]\n`),
        /cognition lock/i,
      );
      assert.match(tmp.memory.readCognition(), /v1/, "held-lock rewrite changed nothing");
      // Backdate the lock: a crashed writer's lock is stolen.
      const stale = new Date(Date.now() - 60_000);
      utimesSync(lockPath, stale, stale);
      const saved = tmp.memory.saveCognition(`# 认知\n\n- v2 [#e${e1.id}]\n`);
      assert.match(saved.content, /v2/);
      assert.match(tmp.memory.readCognition(), /v2/);
      assert.equal(existsSync(lockPath), false, "lock released after the steal+write");
    } finally {
      tmp.cleanup();
    }
  });

  it("manual saveCognition archives the replaced version (history capped at 5)", () => {
    const tmp = createTempMemory();
    try {
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "手改计数 zzmanual12" });
      tmp.memory.saveCognition(`# 认知\n\n- m0 [#e${e1.id}]\n`);
      for (let i = 1; i <= 7; i += 1) {
        tmp.memory.saveCognition(`# 认知\n\n- m${i} [#e${e1.id}]\n`);
      }
      assert.equal(tmp.memory.listCognitionHistory().length, 5);
      assert.match(tmp.memory.readCognition(), /m7/);
      const oldestKept = tmp.memory.readCognitionHistoryEntry(tmp.memory.listCognitionHistory()[0] ?? "");
      assert.match(oldestKept, /m2/, "the two oldest manual versions (m0, m1) were pruned");
    } finally {
      tmp.cleanup();
    }
  });
});
