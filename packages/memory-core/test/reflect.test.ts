import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ReflectionModelInput } from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

describe("idle reflection", () => {
  it("rewrites cognition.md in full, snapshots history, and advances the watermark", async () => {
    const tmp = createTempMemory();
    try {
      const conventions = "# 约定 · bot:planner\n\n- 方案没经我确认之前，不要派 Agent 去改代码。\n";
      tmp.memory.saveConventions(conventions);
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "先看方案对比再决定" });
      const e2 = tmp.memory.append({ actor: "user", kind: "message", content: "验收口径以三条检查为准" });
      tmp.memory.rewriteCognition(`# 认知\n\n- 旧版判断 [#e${e1.id}]\n`);

      let seen: ReflectionModelInput | undefined;
      const next = `# 认知\n\n- 先看方案对比 [#e${e1.id}]\n- 三条验收口径 [#e${e2.id}]\n`;
      const result = await tmp.memory.reflect(async (input) => {
        seen = input;
        return { cognition: next, pendingChecks: [] };
      });

      assert.equal(result.status, "updated");
      assert.equal(result.changed, true);
      assert.equal(result.modelCalled, true);
      assert.deepEqual(seen?.events.map((e) => e.id), [e1.id, e2.id]);
      assert.equal(seen?.conventions, conventions);
      assert.match(seen?.currentCognition ?? "", /旧版判断/);
      assert.equal(seen?.lastEventId, 0);

      assert.equal(tmp.memory.readCognition(), next);
      const history = tmp.memory.listCognitionHistory();
      assert.equal(history.length, 1);
      const snapshot = readFileSync(join(tmp.memory.files.historyDir, history[0] ?? ""), "utf8");
      assert.match(snapshot, /旧版判断/);

      const state = tmp.memory.getReflectionState();
      assert.equal(state.last_event_id, e2.id);
      assert.equal(result.lastEventId, e2.id);
      assert.deepEqual(result.anchorValidation?.valid, [e1.id, e2.id]);
      assert.deepEqual(result.anchorValidation?.dangling, []);
      assert.equal(tmp.memory.readConventions(), conventions);
    } finally {
      tmp.cleanup();
    }
  });

  it("caps cognition.history at 5 versions across repeated reflections", async () => {
    const tmp = createTempMemory();
    try {
      const seed = tmp.memory.append({ actor: "user", kind: "message", content: "初始事件 seed-anchor" });
      tmp.memory.rewriteCognition(`# 认知\n\n- 版本 0 [#e${seed.id}]\n`);

      let nextEvent = seed;
      let version = 0;
      const model = async () => {
        version += 1;
        return `# 认知\n\n- 版本 ${version} [#e${nextEvent.id}]\n`;
      };
      for (let i = 1; i <= 7; i += 1) {
        nextEvent = tmp.memory.append({
          actor: "user",
          kind: "message",
          content: `增量事件 ${i} delta-${i}`,
        });
        const result = await tmp.memory.reflect(model);
        assert.equal(result.changed, true, `reflection ${i}`);
      }

      assert.equal(tmp.memory.listCognitionHistory().length, 5);
      assert.match(tmp.memory.readCognition(), /版本 7/);
      assert.equal(tmp.memory.getReflectionState().last_event_id, nextEvent.id);
    } finally {
      tmp.cleanup();
    }
  });

  it("is a no-op on an empty delta: no model call, no rewrite, watermark unchanged", async () => {
    const tmp = createTempMemory();
    try {
      let calls = 0;
      const counting = async (input: ReflectionModelInput) => {
        calls += 1;
        const anchor = input.events[0]?.id ?? 1;
        return ` cognition [#e${anchor}]\n`;
      };

      // No events at all yet.
      const empty = await tmp.memory.reflect(counting);
      assert.equal(empty.status, "noop");
      assert.equal(empty.modelCalled, false);
      assert.equal(calls, 0);
      assert.equal(tmp.memory.getReflectionState().last_event_id, 0);

      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "第一次反思事件" });
      const first = await tmp.memory.reflect(counting);
      assert.equal(first.changed, true);
      assert.equal(calls, 1);
      const cognitionAfterFirst = tmp.memory.readCognition();
      const historyAfterFirst = tmp.memory.listCognitionHistory().length;

      const second = await tmp.memory.reflect(counting);
      assert.equal(second.status, "noop");
      assert.equal(second.modelCalled, false);
      assert.equal(calls, 1);
      assert.equal(tmp.memory.readCognition(), cognitionAfterFirst);
      assert.equal(tmp.memory.listCognitionHistory().length, historyAfterFirst);
      assert.equal(tmp.memory.getReflectionState().last_event_id, e1.id);
    } finally {
      tmp.cleanup();
    }
  });

  it("skips the rewrite when the model returns the current cognition, but advances the watermark", async () => {
    const tmp = createTempMemory();
    try {
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "第一条增量" });
      await tmp.memory.reflect(async (input) => `# 认知\n\n- 条目 [#e${input.events[0]?.id}]\n`);
      const historyBefore = tmp.memory.listCognitionHistory().length;
      const cognitionBefore = tmp.memory.readCognition();

      const e2 = tmp.memory.append({ actor: "user", kind: "message", content: "第二条增量" });
      const result = await tmp.memory.reflect(async (input) => input.currentCognition);
      assert.equal(result.changed, false);
      assert.equal(result.skipped, true);
      assert.equal(result.status, "noop");
      assert.equal(tmp.memory.readCognition(), cognitionBefore);
      assert.equal(tmp.memory.listCognitionHistory().length, historyBefore);
      assert.equal(tmp.memory.getReflectionState().last_event_id, e2.id);
      assert.ok(e1.id < e2.id);
    } finally {
      tmp.cleanup();
    }
  });

  it("writes conflicts only to pending_checks.json and leaves conventions.md untouched", async () => {
    const tmp = createTempMemory();
    try {
      const conventions = "- 方案没经我确认之前，不要派 Agent 去改代码。\n- 汇报先说结论。\n";
      tmp.memory.saveConventions(conventions);
      const before = readFileSync(tmp.memory.files.conventionsPath, "utf8");
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "按这个改吧，小修不用等方案" });
      const e2 = tmp.memory.append({ actor: "user", kind: "message", content: "直接改这一行" });

      const result = await tmp.memory.reflect(async () => ({
        cognition: `# 认知\n\n- 小修可能直接改 [#e${e1.id}]\n`,
        pendingChecks: [
          {
            conventionExcerpt: "方案没经我确认之前，不要派 Agent 去改代码。",
            suspicion: "用户两次直接要求修改，可能只对小修放开了流程",
            evidenceEventIds: [e1.id, e2.id, 999999],
          },
        ],
      }));

      assert.equal(result.pendingChecks.length, 1);
      assert.equal(result.pendingChecks[0]?.status, "open");
      assert.deepEqual(result.pendingChecks[0]?.evidenceEventIds, [e1.id, e2.id]);

      assert.equal(readFileSync(tmp.memory.files.conventionsPath, "utf8"), before);
      assert.equal(tmp.memory.readConventions(), conventions);

      assert.equal(existsSync(tmp.memory.files.pendingChecksPath), true);
      const parsed = JSON.parse(readFileSync(tmp.memory.files.pendingChecksPath, "utf8")) as {
        checks: Array<Record<string, unknown>>;
      };
      assert.equal(parsed.checks.length, 1);
      assert.equal(parsed.checks[0]?.status, "open");
      assert.deepEqual(parsed.checks[0]?.evidenceEventIds, [e1.id, e2.id]);
      assert.equal(tmp.memory.readPendingChecks().length, 1);

      // Re-flagging the same suspicion must not duplicate the check.
      const e3 = tmp.memory.append({ actor: "user", kind: "message", content: "又一次直接改" });
      const again = await tmp.memory.reflect(async (input) => ({
        cognition: input.currentCognition,
        pendingChecks: [
          {
            conventionExcerpt: "方案没经我确认之前，不要派 Agent 去改代码。",
            suspicion: "用户两次直接要求修改，可能只对小修放开了流程",
            evidenceEventIds: [e1.id, e2.id],
          },
        ],
      }));
      assert.deepEqual(again.pendingChecks, []);
      assert.equal(tmp.memory.readPendingChecks().length, 1);
      assert.equal(tmp.memory.getReflectionState().last_event_id, e3.id);
      assert.equal(readFileSync(tmp.memory.files.conventionsPath, "utf8"), before);
    } finally {
      tmp.cleanup();
    }
  });

  it("contains no conventions write path in reflection code (read-only invariant)", () => {
    const reflectPath = fileURLToPath(new URL("../src/reflect.ts", import.meta.url));
    const source = readFileSync(reflectPath, "utf8");
    assert.doesNotMatch(
      source,
      /saveConventions|addConvention|removeConvention|rewriteConventions|writeConventions|updateConvention|patchConvention/,
    );
    assert.match(source, /readConventions\(\)/);
    assert.match(source, /pendingChecksPath|appendPendingChecks/);
  });

  it("aborts before any commit when the model emits dangling anchors", async () => {
    const tmp = createTempMemory();
    try {
      const conventions = "- 保持原样\n";
      tmp.memory.saveConventions(conventions);
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "有效增量事件" });
      tmp.memory.rewriteCognition(`# 认知\n\n- 当前版 [#e${e1.id}]\n`);
      const cognitionBefore = tmp.memory.readCognition();
      const historyBefore = tmp.memory.listCognitionHistory().length;

      await assert.rejects(
        tmp.memory.reflect(async () => ({
          cognition: "# 认知\n\n- 悬空判断 [#e999999]\n",
          pendingChecks: [
            { conventionExcerpt: "保持原样", suspicion: "不应落盘", evidenceEventIds: [e1.id] },
          ],
          episodes: [{ title: "不应创建", summary: "不应落盘" }],
        })),
        /dangling anchors/i,
      );

      assert.equal(tmp.memory.readCognition(), cognitionBefore);
      assert.equal(tmp.memory.listCognitionHistory().length, historyBefore);
      assert.equal(tmp.memory.getReflectionState().last_event_id, 0);
      assert.deepEqual(tmp.memory.readPendingChecks(), []);
      assert.equal(existsSync(tmp.memory.files.pendingChecksPath), false);
      assert.deepEqual(tmp.memory.listEpisodes(), []);
      assert.equal(tmp.memory.readConventions(), conventions);
    } finally {
      tmp.cleanup();
    }
  });

  it("rejects an empty model cognition without advancing the watermark", async () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({ actor: "user", kind: "message", content: "待反思事件" });
      await assert.rejects(tmp.memory.reflect(async () => "   \n"), /empty cognition/i);
      assert.equal(tmp.memory.getReflectionState().last_event_id, 0);
      assert.equal(tmp.memory.readCognition(), "");
    } finally {
      tmp.cleanup();
    }
  });

  it("creates optional L1 episodes from the model output and does not duplicate them", async () => {
    const tmp = createTempMemory();
    try {
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "讨论端口镜像方案" });
      const e2 = tmp.memory.append({ actor: "bot", kind: "message", content: "方案比较完成，等待确认" });

      const result = await tmp.memory.reflect(async () => ({
        cognition: `# 认知\n\n- 端口镜像等确认 [#e${e2.id}]\n`,
        episodes: [
          { kind: "chat_segment", title: "端口镜像方案讨论", summary: "比较两种方案并等待用户确认" },
        ],
      }));

      assert.equal(result.episodesCreated.length, 1);
      assert.equal(result.episodesCreated[0]?.start_event_id, e1.id);
      assert.equal(result.episodesCreated[0]?.end_event_id, e2.id);
      const cards = tmp.memory.memory_episodes();
      assert.equal(cards.length, 1);
      assert.match(cards[0]?.title ?? "", /端口镜像方案讨论/);

      // Empty delta: no second episode.
      const noop = await tmp.memory.reflect(async () => {
        throw new Error("model must not be called on empty delta");
      });
      assert.equal(noop.status, "noop");
      assert.equal(tmp.memory.memory_episodes().length, 1);

      // Same episode proposed again after a new event: deduped by range/content.
      tmp.memory.append({ actor: "user", kind: "message", content: "补充一句" });
      const again = await tmp.memory.reflect(async (input) => ({
        cognition: input.currentCognition,
        episodes: [
          {
            kind: "chat_segment",
            title: "端口镜像方案讨论",
            summary: "比较两种方案并等待用户确认",
            startEventId: e1.id,
            endEventId: e2.id,
          },
        ],
      }));
      assert.deepEqual(again.episodesCreated, []);
      assert.equal(tmp.memory.memory_episodes().length, 1);
    } finally {
      tmp.cleanup();
    }
  });
});
