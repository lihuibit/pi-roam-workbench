import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import * as api from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

describe("conventions.md write isolation", () => {
  it("lets explicit user APIs read and write verbatim text", () => {
    const tmp = createTempMemory();
    try {
      const original = "# 约定 · bot:planner\n\n- 方案没经我确认之前，不要派 Agent 去改代码。\n";
      tmp.memory.saveConventions(original);
      assert.equal(tmp.memory.readConventions(), original);
      assert.equal(readFileSync(tmp.memory.files.conventionsPath, "utf8"), original);

      tmp.memory.addConvention("汇报先说结论，再给改动文件和测试结果。", 40);
      const afterAdd = tmp.memory.readConventions();
      assert.match(afterAdd, /\[#e40\] 汇报先说结论，再给改动文件和测试结果。/);
      assert.match(afterAdd, /方案没经我确认之前/);

      tmp.memory.removeConvention("汇报先说结论");
      const afterRemove = tmp.memory.readConventions();
      assert.equal(afterRemove.includes("汇报先说结论"), false);
      assert.match(afterRemove, /方案没经我确认之前/);
    } finally {
      tmp.cleanup();
    }
  });

  it("exposes no model or reflection write entrypoints for conventions", () => {
    const exported = Object.keys(api);
    const forbidden = exported.filter((name) =>
      /reflect.*convention|model.*convention|writeConvention|updateConvention|patchConvention/i.test(name),
    );
    assert.deepEqual(forbidden, []);

    const tmp = createTempMemory();
    try {
      tmp.memory.saveConventions("- keep this user wording\n");
      tmp.memory.rewriteCognition("# 认知\n\n- 一条判断 [#e1]\n");
      assert.equal(tmp.memory.readConventions(), "- keep this user wording\n");

      const fileExports = Object.getOwnPropertyNames(Object.getPrototypeOf(tmp.memory.files));
      assert.equal(fileExports.includes("rewriteConventions"), false);
      assert.equal(fileExports.includes("reflectConventions"), false);
      assert.ok(fileExports.includes("saveConventions"));
      assert.ok(fileExports.includes("readConventions"));
    } finally {
      tmp.cleanup();
    }
  });

  it("rejects empty excerpts in removeConvention instead of wiping conventions", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.saveConventions("- keep this user wording\n- another rule\n");
      assert.throws(() => tmp.memory.removeConvention(""), /empty/i);
      assert.throws(() => tmp.memory.removeConvention("   "), /empty/i);
      assert.equal(
        tmp.memory.readConventions(),
        "- keep this user wording\n- another rule\n",
      );
    } finally {
      tmp.cleanup();
    }
  });
});
