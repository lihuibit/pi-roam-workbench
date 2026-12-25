import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildCognitionDeltaTail,
  truncateConventionsForRepaste,
  type BotIdentityInfo,
} from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

describe("PR #11 three-layer conventions files", () => {
  it("saves/read each layer verbatim at its canonical path", () => {
    const tmp = createTempMemory({ workspaceId: "ws-a" });
    try {
      tmp.memory.saveGlobalConventions("- 全局红线：不直推。\n");
      tmp.memory.saveWorkspaceConventions("- 工作区约定：先写方案。\n");
      tmp.memory.saveConventions("- 本 Bot 约定：汇报先说结论。\n");

      assert.equal(readFileSync(join(tmp.root, "global", "conventions.md"), "utf8"), "- 全局红线：不直推。\n");
      assert.equal(
        readFileSync(join(tmp.root, "workspaces", "ws-a", "conventions.md"), "utf8"),
        "- 工作区约定：先写方案。\n",
      );
      assert.equal(
        readFileSync(join(tmp.root, "bots", "planner", "conventions.md"), "utf8"),
        "- 本 Bot 约定：汇报先说结论。\n",
      );

      const layered = tmp.memory.readLayeredConventions();
      assert.equal(layered.global, "- 全局红线：不直推。\n");
      assert.equal(layered.workspace, "- 工作区约定：先写方案。\n");
      assert.equal(layered.bot, "- 本 Bot 约定：汇报先说结论。\n");
      // Legacy bot-layer accessor still reads the bot layer.
      assert.equal(tmp.memory.readConventions(), layered.bot);

      tmp.memory.saveLayerConventions("workspace", "- 工作区约定 v2\n");
      assert.equal(tmp.memory.readWorkspaceConventions(), "- 工作区约定 v2\n");
      assert.throws(() => tmp.memory.saveLayerConventions("nope" as never, "x"), /Unknown conventions layer/);
    } finally {
      tmp.cleanup();
    }
  });

  it("workspace layer is empty (reads) / refused (writes) when no workspace is bound", () => {
    const tmp = createTempMemory();
    try {
      assert.equal(tmp.memory.readWorkspaceConventions(), "");
      assert.throws(() => tmp.memory.saveWorkspaceConventions("x"), /no workspace bound/);
      assert.equal(tmp.memory.readLayeredConventions().workspace, "");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #11 fixed injection order and freshness", () => {
  it("orders identity, global/workspace/bot conventions, cognition, titles, capabilities; titles are pointers only", () => {
    const identity: BotIdentityInfo = {
      botId: "planner",
      name: "Planner",
      profile: "负责拆解与派活，不写代码。",
      workspaceId: "ws-a",
      workspaceName: "TCSGW 项目",
      workspaceDir: "/srv/tcsgw",
    };
    const tmp = createTempMemory({ workspaceId: "ws-a", identity });
    try {
      tmp.memory.saveGlobalConventions("- 全局约定原文 GGG\n");
      tmp.memory.saveWorkspaceConventions("- 工作区约定原文 WWW\n");
      tmp.memory.saveConventions("- 本 Bot 约定原文 BBB\n");
      const event = tmp.memory.append({ actor: "user", kind: "message", content: "先看方案对比" });
      tmp.memory.rewriteCognition(`# 认知\n\n- 倾向先看方案 [#e${event.id}]\n`);
      tmp.memory.createEpisode({
        kind: "chat_segment",
        title: "方案讨论标题",
        summary: "摘要全文机密哨兵 SECRET_SUMMARY_SENTINEL",
        startEventId: event.id,
        endEventId: event.id,
      });

      const rendered = tmp.memory.render(1);
      const prefix = rendered.staticPrefix;
      const order = [
        "Planner",
        "负责拆解与派活，不写代码。",
        "TCSGW 项目",
        "/srv/tcsgw",
        "全局约定原文 GGG",
        "工作区约定原文 WWW",
        "本 Bot 约定原文 BBB",
      ];
      let at = -1;
      for (const needle of order) {
        const idx = prefix.indexOf(needle);
        assert.ok(idx > at, `${needle} must appear after the previous block (got ${idx} after ${at})`);
        at = idx;
      }
      assert.match(prefix, /most specific layer wins/);
      assert.equal(rendered.hasConventions, true);

      const snapshot = rendered.epochSnapshot;
      const cogAt = snapshot.indexOf("倾向先看方案");
      const segAt = snapshot.indexOf("方案讨论标题");
      const capAt = snapshot.indexOf("## Capabilities");
      assert.ok(cogAt >= 0 && segAt > cogAt && capAt > segAt, "cognition, then segment titles, then capabilities");
      assert.match(snapshot, /\[ep 1\] 方案讨论标题 \(events 1-1\)/);
      assert.ok(!snapshot.includes("SECRET_SUMMARY_SENTINEL"), "full episode summaries are never injected by default");
      assert.match(snapshot, /mcp__<server>__<tool>/, "capability notes may name the mcp tool family");
      assert.match(snapshot, /updates between turns/, "capability notes say the MCP list updates");
      assert.match(snapshot, /memory_bookmark/, "capability notes cover bookmarks");
      assert.match(snapshot, /delegate_to_agent/, "capability notes cover delegation");
    } finally {
      tmp.cleanup();
    }
  });

  it("sees profile and convention saves on the very next render within the same epoch", () => {
    let profile = "旧简介";
    const tmp = createTempMemory({
      workspaceId: "ws-a",
      identity: () => ({
        botId: "planner",
        name: "Planner",
        profile,
        workspaceId: "ws-a",
        workspaceName: "项目 A",
        workspaceDir: "/srv/a",
      }),
    });
    try {
      tmp.memory.saveConventions("- 旧约定\n");
      const first = tmp.memory.render(7);
      assert.match(first.staticPrefix, /旧简介/);
      assert.match(first.staticPrefix, /旧约定/);
      const snapshotBefore = first.epochSnapshot;

      profile = "新简介：只做验收";
      tmp.memory.saveLayerConventions("bot", "- 新约定：先确认\n");
      tmp.memory.saveLayerConventions("global", "- 新全局约定\n");
      tmp.memory.saveLayerConventions("workspace", "- 新工作区约定\n");

      const second = tmp.memory.render(7);
      assert.match(second.staticPrefix, /新简介：只做验收/);
      assert.match(second.staticPrefix, /新约定：先确认/);
      assert.match(second.staticPrefix, /新全局约定/);
      assert.match(second.staticPrefix, /新工作区约定/);
      assert.ok(!second.staticPrefix.includes("旧约定"), "replaced convention text must not linger");
      assert.equal(second.epochSnapshot, snapshotBefore, "cognition snapshot stays epoch-stable");
      assert.equal(second.conventionsBlock.includes("- 新约定：先确认"), true);
    } finally {
      tmp.cleanup();
    }
  });

  it("updateBotIdentity replaces a static identity for the next render", () => {
    const tmp = createTempMemory({ workspaceId: "ws-a" });
    try {
      tmp.memory.saveConventions("- 规矩\n");
      assert.match(tmp.memory.render(1).staticPrefix, /- Name: planner/);
      tmp.memory.updateBotIdentity({
        botId: "planner",
        name: "Planner",
        profile: "新身份简介",
        workspaceId: "ws-a",
        workspaceName: "项目",
        workspaceDir: "/srv/x",
      });
      assert.match(tmp.memory.render(1).staticPrefix, /新身份简介/);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #11 cognition delta add/modify/delete", () => {
  it("expresses additions, modifications and deletions distinctly", () => {
    const previous = "# 认知\n\n- 保留的判断 A\n- 被修改的旧判断 B\n- 被删除的判断 C\n";
    const current = "# 认知\n\n- 保留的判断 A\n- 被修改的新判断 B2\n- 全新增加的判断 D\n";
    const delta = buildCognitionDeltaTail(previous, current);
    assert.match(delta, /Modified:/);
    assert.match(delta, /- - 被修改的旧判断 B/);
    assert.match(delta, /\+ - 被修改的新判断 B2/);
    assert.match(delta, /Added:/);
    assert.match(delta, /\+ - 全新增加的判断 D/);
    assert.match(delta, /Deleted:/);
    assert.match(delta, /- - 被删除的判断 C/);
    assert.ok(!delta.includes("保留的判断 A"), "unchanged lines are not repeated in the delta");
  });

  it("classifies short edited bullets as modifications, unrelated short lines as delete+add", () => {
    const edited = buildCognitionDeltaTail("# 认知\n\n- b [#e2]\n- keep\n", "# 认知\n\n- b changed [#e2]\n- keep\n");
    assert.match(edited, /Modified:/);
    assert.match(edited, /- - b \[#e2\]/);
    assert.match(edited, /\+ - b changed \[#e2\]/);
    assert.ok(!edited.includes("Added:"), "a short-line edit is one modification, not add+delete");
    assert.ok(!edited.includes("Deleted:"));

    const unrelated = buildCognitionDeltaTail("# 认知\n\n- b [#e2]\n- keep\n", "# 认知\n\n- zzz [#e9]\n- keep\n");
    assert.match(unrelated, /Deleted:/);
    assert.match(unrelated, /Added:/);
    assert.ok(!unrelated.includes("Modified:"), "unrelated short lines must not false-positive as a modification");
  });

  it("surfaces mid-epoch cognition rewrites as a delta while the snapshot stays put", () => {
    const tmp = createTempMemory();
    try {
      const e = tmp.memory.append({ actor: "user", kind: "message", content: "首条" });
      tmp.memory.rewriteCognition(`# 认知\n\n- 甲判断 [#e${e.id}]\n- 乙判断 [#e${e.id}]\n`);
      const first = tmp.memory.render(3);
      assert.equal(first.deltaTail, "");

      tmp.memory.rewriteCognition(`# 认知\n\n- 甲判断已更新 [#e${e.id}]\n- 丙判断 [#e${e.id}]\n`);
      const mid = tmp.memory.render(3);
      assert.equal(mid.epochSnapshot, first.epochSnapshot);
      assert.match(mid.deltaTail, /Modified:/);
      assert.match(mid.deltaTail, /甲判断已更新/);
      assert.match(mid.deltaTail, /Added:/);
      assert.match(mid.deltaTail, /丙判断/);
      assert.match(mid.deltaTail, /Deleted:/);
      assert.match(mid.deltaTail, /乙判断(?!已更新)/);

      const next = tmp.memory.render(4);
      assert.equal(next.deltaTail, "");
      assert.match(next.epochSnapshot, /甲判断已更新/);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #11 convention re-paste truncation", () => {
  it("keeps the original text (line-boundary prefix) and reports truncation instead of summarizing", () => {
    const head = "## Conventions\n\n- 第一条约定原文\n";
    const huge = `${head}${"长约定行。".repeat(4000)}\n- 末尾哨兵 SHOULD_BE_CUT\n`;
    const { text, truncated } = truncateConventionsForRepaste(huge, 100);
    assert.equal(truncated, true);
    assert.ok(text.startsWith(head), "kept text is the verbatim prefix");
    assert.ok(!text.includes("SHOULD_BE_CUT"));
    const small = truncateConventionsForRepaste(head, 8000);
    assert.equal(small.truncated, false);
    assert.equal(small.text, head);
  });
});
