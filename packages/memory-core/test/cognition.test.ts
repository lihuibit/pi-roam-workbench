import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MemoryFiles } from "../src/files.ts";
import { createTempMemory } from "./helpers.ts";

describe("cognition.md", () => {
  it("rewrites atomically, caps history at 5 versions, truncates budget, and validates anchors", () => {
    const tmp = createTempMemory();
    try {
      const event = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "验收口径以这三条检查为准",
      });

      tmp.memory.rewriteCognition(`# 认知\n\n- 初版 [#e${event.id}]\n`);
      assert.equal(existsSync(tmp.memory.files.cognitionPath), true);
      assert.equal(
        readdirSync(tmp.memory.dataDir).some((name) => name.endsWith(".tmp")),
        false,
      );

      for (let i = 0; i < 7; i += 1) {
        tmp.memory.rewriteCognition(`# 认知\n\n- 版本 ${i} [#e${event.id}]\n`);
      }
      const history = tmp.memory.listCognitionHistory();
      assert.ok(history.length <= 5, `history length ${history.length}`);
      assert.equal(history.length, 5);

      const current = readFileSync(tmp.memory.files.cognitionPath, "utf8");
      assert.match(current, /版本 6/);

      const long = `# 认知\n\n${Array.from({ length: 80 }, (_, i) => `- 条目 ${i} 需要占用预算`).join("\n")}\n`;
      const rewritten = tmp.memory.rewriteCognition(long, 40);
      assert.equal(rewritten.truncated, true);
      assert.ok(rewritten.content.length < long.length);
      assert.equal(tmp.memory.readCognition(), rewritten.content);

      const valid = tmp.memory.validateCognitionAnchors(`- 有效锚点 [#e${event.id}]\n`);
      assert.deepEqual(valid.valid, [event.id]);
      assert.deepEqual(valid.dangling, []);

      const dangling = tmp.memory.validateCognitionAnchors("- 悬空锚点 [#e99999]\n");
      assert.deepEqual(dangling.valid, []);
      assert.deepEqual(dangling.dangling, [99999]);
    } finally {
      tmp.cleanup();
    }
  });

  it("reports anchor validation in the rewrite result when wired to the event log", () => {
    const tmp = createTempMemory();
    try {
      const event = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "验收口径以这三条检查为准",
      });

      const ok = tmp.memory.rewriteCognition(`# 认知\n\n- 有效锚点 [#e${event.id}]\n`);
      assert.deepEqual(ok.anchorValidation?.valid, [event.id]);
      assert.deepEqual(ok.anchorValidation?.dangling, []);

      const bad = tmp.memory.rewriteCognition("# 认知\n\n- 悬空锚点 [#e99999]\n");
      assert.deepEqual(bad.anchorValidation?.valid, []);
      assert.deepEqual(bad.anchorValidation?.dangling, [99999]);
      assert.match(tmp.memory.readCognition(), /悬空锚点/);
    } finally {
      tmp.cleanup();
    }
  });

  it("returns null anchorValidation when no validator is provided", () => {
    const tmp = createTempMemory();
    try {
      const files = new MemoryFiles({ dataDir: join(tmp.root, "standalone") });
      const result = files.rewriteCognition("# 认知\n\n- 无校验条目\n");
      assert.equal(result.anchorValidation, null);
    } finally {
      tmp.cleanup();
    }
  });
});
