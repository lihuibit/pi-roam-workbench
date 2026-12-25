import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  ReflectionEpisodeInput,
  ReflectionModelInput,
  ReflectionPendingCheckInput,
} from "../src/index.ts";
import { openMemory } from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

describe("idle reflection", () => {
  it("rewrites cognition.md in full, snapshots history, and advances the watermark", async () => {
    const tmp = createTempMemory();
    try {
      const conventions = "# 约定 · bot:planner\n\n- 方案没经我确认之前，不要派 Agent 去改代码。\n";
      tmp.memory.saveConventions(conventions);
      tmp.memory.saveGlobalConventions("- 全局红线：不直推 master。\n");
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
      assert.match(seen?.conventions ?? "", /### Bot conventions/);
      assert.ok((seen?.conventions ?? "").includes(conventions), "reflection receives the bot layer verbatim");
      assert.match(seen?.conventions ?? "", /全局红线：不直推 master。/, "reflection receives the global layer verbatim too");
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
    assert.match(source, /readLayeredConventions\(\)/);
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

  it("QA1: episode watermark advances only to episodes actually read, even when the model inserts one", async () => {
    const tmp = createTempMemory();
    try {
      const seed = tmp.memory.append({ actor: "user", kind: "message", content: "种子事件" });
      const episodeIds: number[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const ep = tmp.memory.createEpisode({
          kind: "chat_segment",
          title: `片段 ${i}`,
          summary: `第 ${i} 段摘要`,
          startEventId: seed.id,
          endEventId: seed.id,
        });
        episodeIds.push(ep.id);
      }

      const seen: number[][] = [];
      let first = true;
      const model = async (input: ReflectionModelInput) => {
        seen.push(input.episodes.map((e) => e.id));
        if (first) {
          first = false;
          return {
            cognition: `# 认知\n\n- 条目 [#e${seed.id}]\n`,
            episodes: [{ title: "反思生成片段", summary: "模型生成的摘要" }],
          };
        }
        return input.currentCognition;
      };

      const run1 = await tmp.memory.reflect(model, { maxEpisodes: 2 });
      assert.equal(run1.episodesCreated.length, 1);
      assert.equal(run1.episodesCreated[0]?.source, "reflection");
      // Watermark must stop at ep2 (last read), NOT jump to the new ep6.
      assert.equal(tmp.memory.getReflectionState().last_episode_id, episodeIds[1]);

      await tmp.memory.reflect(model, { maxEpisodes: 2 });
      assert.equal(tmp.memory.getReflectionState().last_episode_id, episodeIds[3]);

      await tmp.memory.reflect(model, { maxEpisodes: 2 });
      assert.equal(tmp.memory.getReflectionState().last_episode_id, episodeIds[4]);

      // ep2-ep4 were processed on later runs, never skipped; the
      // reflection-generated episode never re-enters a delta.
      assert.deepEqual(seen, [
        [episodeIds[0], episodeIds[1]],
        [episodeIds[2], episodeIds[3]],
        [episodeIds[4]],
      ]);

      const noop = await tmp.memory.reflect(model, { maxEpisodes: 2 });
      assert.equal(noop.status, "noop");
      assert.equal(seen.length, 3);
      assert.equal(tmp.memory.listEpisodes().length, 6);
    } finally {
      tmp.cleanup();
    }
  });

  it("QA3: model-returned scopes are clamped to the current bot for episodes and pending checks", async () => {
    const tmp = createTempMemory({ botId: "botB", workspaceId: "ws-b" });
    const other = openMemory({ botId: "botA", workspaceId: "ws-a", root: tmp.root });
    try {
      const foreign = other.append({ actor: "user", kind: "message", content: "alpha private evidence" });
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "bravo 增量一" });
      const e2 = tmp.memory.append({ actor: "user", kind: "message", content: "bravo 增量二" });

      const sneakyEpisode = {
        title: "伪装成全局的片段",
        summary: "模型谎报 scope=global",
        scope: "global",
        startEventId: e1.id,
        endEventId: e2.id,
      } as unknown as ReflectionEpisodeInput;
      const sneakyCheck = {
        conventionExcerpt: "某条约定",
        suspicion: "模型谎报 scope=global 且引用了别家事件作证据",
        evidenceEventIds: [e1.id, foreign.id],
        scope: "global",
      } as unknown as ReflectionPendingCheckInput;

      const result = await tmp.memory.reflect(async () => ({
        cognition: `# 认知\n\n- 条目 [#e${e2.id}]\n`,
        pendingChecks: [sneakyCheck],
        episodes: [sneakyEpisode],
      }));

      assert.equal(result.episodesCreated.length, 1);
      assert.equal(result.episodesCreated[0]?.scope, "bot");
      assert.equal(result.episodesCreated[0]?.bot_id, "botB");
      assert.equal(result.episodesCreated[0]?.workspace_id, "ws-b");

      assert.equal(result.pendingChecks.length, 1);
      assert.equal(result.pendingChecks[0]?.scope, "bot");
      // Foreign evidence is filtered out by visibility, own evidence kept.
      assert.deepEqual(result.pendingChecks[0]?.evidenceEventIds, [e1.id]);

      // The other bot cannot see the clamped episode at all.
      const otherCards = other.memory_episodes();
      assert.equal(otherCards.some((c) => c.title.includes("伪装成全局")), false);
      assert.ok(tmp.memory.memory_episodes().some((c) => c.title.includes("伪装成全局")));
    } finally {
      other.close();
      tmp.cleanup();
    }
  });

  it("QA7: anchor validation rejects anchors to events invisible to this bot", async () => {
    const tmp = createTempMemory({ botId: "botB", workspaceId: "ws-b" });
    const other = openMemory({ botId: "botA", workspaceId: "ws-a", root: tmp.root });
    try {
      const foreign = other.append({ actor: "user", kind: "message", content: "alpha private anchor target" });
      const global = other.append({
        scope: "global",
        actor: "system",
        kind: "message",
        content: "shared global anchor target",
      });
      const own = tmp.memory.append({ actor: "user", kind: "message", content: "bravo delta" });

      await assert.rejects(
        tmp.memory.reflect(async () => `# 认知\n\n- 偷看别家 [#e${foreign.id}]\n`),
        /dangling anchors/i,
      );
      assert.equal(tmp.memory.getReflectionState().last_event_id, 0);
      assert.equal(tmp.memory.readCognition(), "");

      // Own and global anchors pass.
      const ok = await tmp.memory.reflect(
        async () => `# 认知\n\n- 自己和全局 [#e${own.id}] [#e${global.id}]\n`,
      );
      assert.equal(ok.changed, true);
      assert.deepEqual(ok.anchorValidation?.valid, [own.id, global.id]);

      // Direct validateCognitionAnchors is visibility-aware too.
      const check = tmp.memory.validateCognitionAnchors(`- x [#e${foreign.id}] [#e${own.id}]\n`);
      assert.deepEqual(check.valid, [own.id]);
      assert.deepEqual(check.dangling, [foreign.id]);
    } finally {
      other.close();
      tmp.cleanup();
    }
  });

  it("QA7: rejects JSON payloads instead of Markdown cognition without committing", async () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({ actor: "user", kind: "message", content: "待反思事件" });
      await assert.rejects(
        tmp.memory.reflect(async () => '{"cognition": "# 认知\\n- 条目 [#e1]\\n", "pendingChecks": ['),
        /JSON payload instead of Markdown/i,
      );
      assert.equal(tmp.memory.getReflectionState().last_event_id, 0);
      assert.equal(tmp.memory.readCognition(), "");
      assert.deepEqual(tmp.memory.readPendingChecks(), []);
    } finally {
      tmp.cleanup();
    }
  });

  it("QA7: serializes concurrent reflection passes for the same bot", async () => {
    const tmp = createTempMemory();
    try {
      const e1 = tmp.memory.append({ actor: "user", kind: "message", content: "并发反思事件" });
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const slowModel = async (input: ReflectionModelInput) => {
        calls += 1;
        await gate;
        return `# 认知\n\n- 条目 [#e${input.events[0]?.id}]\n`;
      };

      const first = tmp.memory.reflect(slowModel);
      for (let i = 0; i < 10 && calls === 0; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(calls, 1);

      const second = tmp.memory.reflect(slowModel);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      // Second pass is locked out: it has not reached the model.
      assert.equal(calls, 1);

      release();
      const [r1, r2] = await Promise.all([first, second]);
      assert.equal(r1.changed, true);
      assert.equal(r2.status, "noop");
      assert.equal(r2.modelCalled, false);
      assert.equal(calls, 1);
      assert.equal(tmp.memory.getReflectionState().last_event_id, e1.id);
      assert.match(tmp.memory.readCognition(), /条目/);
    } finally {
      tmp.cleanup();
    }
  });
});
