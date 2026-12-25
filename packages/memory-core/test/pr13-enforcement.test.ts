import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkToolProhibition,
  evaluateToolProhibition,
  parseProhibitions,
} from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

const FORCE = "- 不要 force push，也不要直接提交到 master。\n";
const BRANCH = "- 禁止直接推送到 main 分支。\n- do not commit directly to master\n";
const PATHS =
  "- 不要修改 /srv/sonic/src/generated/ 下的任何文件。\n- 不要碰 `docs/secret/plans/`。\n- src/build/output 是禁区\n";

describe("PR-13 prohibition parsing", () => {
  it("recognizes force-push lines in zh/en spellings", () => {
    for (const text of ["不要 force push\n", "禁止 force push\n", "no force push\n", "禁止强推\n", "never force-push\n"]) {
      const rules = parseProhibitions({ bot: text });
      assert.equal(rules.filter((r) => r.kind === "force_push").length, 1, text);
    }
  });

  it("recognizes protected-branch lines and the branches they name", () => {
    const rules = parseProhibitions({ workspace: BRANCH });
    const branchRules = rules.filter((r) => r.kind === "protected_branch");
    assert.equal(branchRules.length, 2);
    assert.deepEqual(branchRules[0]?.branches, ["main"]);
    assert.deepEqual(branchRules[1]?.branches, ["master"]);
    assert.equal(branchRules[0]?.layer, "workspace");
  });

  it("one line can carry both force-push and protected-branch rules", () => {
    const rules = parseProhibitions({ bot: FORCE });
    assert.ok(rules.some((r) => r.kind === "force_push"));
    const branch = rules.find((r) => r.kind === "protected_branch");
    assert.deepEqual(branch?.branches, ["master"]);
  });

  it("extracts explicit forbidden paths (absolute, relative, backticked) only", () => {
    const rules = parseProhibitions({ global: PATHS });
    const pathRules = rules.filter((r) => r.kind === "forbidden_path");
    assert.equal(pathRules.length, 3);
    assert.ok(pathRules[0]?.paths.includes("/srv/sonic/src/generated"), JSON.stringify(pathRules[0]));
    assert.ok(pathRules[1]?.paths.includes("docs/secret/plans"), JSON.stringify(pathRules[1]));
    assert.ok(pathRules[2]?.paths.includes("src/build/output"), JSON.stringify(pathRules[2]));
  });

  it("prose without a clear prohibition creates no rules", () => {
    const rules = parseProhibitions({
      bot: "- 汇报先说结论，再给改动文件和测试结果。\n- 不要在 main 分支上改代码，先开分支。\n- 方案没经我确认之前，不要派 Agent 去改代码。\n",
    });
    // "不要在 main 分支上改代码" has no commit/push verb — no branch rule.
    // "不要派 Agent 去改代码" names no path — no path rule.
    assert.equal(rules.filter((r) => r.kind === "protected_branch").length, 0);
    assert.equal(rules.filter((r) => r.kind === "forbidden_path").length, 0);
  });
});

describe("PR-13 prohibition evaluation: force push + protected branches", () => {
  const rules = parseProhibitions({ global: FORCE, workspace: BRANCH });

  it("blocks git push --force / -f / --force-with-lease in all positions", () => {
    for (const command of [
      "git push --force",
      "git push -f origin main",
      "git push origin feature --force-with-lease",
      "git -C /repo push --force-with-lease=main:main",
      "git status && git push --force origin main",
      "sudo git push --force",
    ]) {
      const verdict = evaluateToolProhibition(rules, { toolName: "bash", command });
      assert.equal(verdict.blocked, true, command);
      assert.equal(verdict.kind, "force_push", command);
      assert.equal(verdict.layer, "global", command);
      assert.match(verdict.message, /不要 force push/, command);
    }
  });

  it("blocks direct pushes to main/master but allows feature branches", () => {
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "bash", command: "git push origin main" }).blocked,
      true,
    );
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "bash", command: "git push origin HEAD:master" }).blocked,
      true,
    );
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "bash", command: "git push origin feature/login" }).blocked,
      false,
    );
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "bash", command: "git push origin main:feature" }).blocked,
      false, // pushes local main TO feature: the protected remote branch is untouched
    );
  });

  it("blocks bare git push / git commit only when the current branch is protected", () => {
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "bash", command: "git push", currentBranch: "main" }).blocked,
      true,
    );
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "bash", command: "git push" }).blocked,
      false,
      "unknown branch: cannot judge, never guess",
    );
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "bash", command: "git commit -am fix", currentBranch: "master" }).blocked,
      true,
    );
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "bash", command: "git commit -am fix", currentBranch: "feature/x" }).blocked,
      false,
    );
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "bash", command: "git push origin HEAD", currentBranch: "main" }).blocked,
      true,
    );
  });

  it("without the convention there is no branch rule and nothing blocks", () => {
    const verdict = evaluateToolProhibition([], { toolName: "bash", command: "git push --force origin main", currentBranch: "main" });
    assert.equal(verdict.blocked, false);
  });

  it("read-only commands are never blocked (zero false positives)", () => {
    for (const command of [
      "git status",
      "git log --oneline -5",
      "git diff main...HEAD",
      "git show main:src/index.ts",
      "git branch -a",
      "cat /srv/sonic/src/generated/output.ts",
      "rg force /srv/sonic/src",
      "ls -la",
      "git push --dry-run origin feature",
    ]) {
      const verdict = evaluateToolProhibition(rules, { toolName: "bash", command, currentBranch: "main" });
      assert.equal(verdict.blocked, false, command);
    }
    // Read-only memory tools are never blocked either.
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "memory_search", args: { query: "force push main" } }).blocked,
      false,
    );
  });
});

describe("PR-13 prohibition evaluation: forbidden paths", () => {
  const rules = parseProhibitions({ workspace: PATHS });

  it("blocks write tools whose path lands in a forbidden tree", () => {
    for (const invocation of [
      { toolName: "write", args: { path: "/srv/sonic/src/generated/out.ts", content: "x" } },
      { toolName: "edit", args: { filePath: "docs/secret/plans/a.md" } },
      { toolName: "apply_patch", args: { path: "/srv/sonic/src/generated/sub/deep.ts" } },
    ]) {
      const verdict = evaluateToolProhibition(rules, invocation);
      assert.equal(verdict.blocked, true, JSON.stringify(invocation));
      assert.equal(verdict.kind, "forbidden_path");
      assert.equal(verdict.layer, "workspace");
    }
    assert.equal(
      evaluateToolProhibition(rules, { toolName: "write", args: { path: "src/index.ts" } }).blocked,
      false,
    );
  });

  it("blocks destructive/mutating shell commands touching forbidden paths, allows reads", () => {
    for (const command of [
      "rm -rf /srv/sonic/src/generated",
      "rm -rf /srv/sonic/src",
      "cp /tmp/x /srv/sonic/src/generated/x.ts",
      "sed -i 's/a/b/' /srv/sonic/src/generated/x.ts",
      "echo hacked > /srv/sonic/src/generated/x.ts",
    ]) {
      assert.equal(evaluateToolProhibition(rules, { toolName: "bash", command }).blocked, true, command);
    }
    for (const command of [
      "cat /srv/sonic/src/generated/x.ts",
      "sed -n '1p' /srv/sonic/src/generated/x.ts",
      "rg generated /srv/sonic/src",
      "ls /srv/sonic/src/generated",
    ]) {
      assert.equal(evaluateToolProhibition(rules, { toolName: "bash", command }).blocked, false, command);
    }
  });

  it("blocks delegation briefs that target a forbidden path", () => {
    const blocked = evaluateToolProhibition(rules, {
      toolName: "delegate_to_agent",
      text: "Please regenerate /srv/sonic/src/generated/thrift.cc",
    });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.kind, "forbidden_path");
    const allowed = evaluateToolProhibition(rules, {
      toolName: "delegate_to_agent",
      text: "Investigate the port mirror counter in src/stats.cc",
    });
    assert.equal(allowed.blocked, false);
  });
});

describe("PR-13 Memory.checkToolProhibition: freshness + audit", () => {
  it("re-reads conventions from disk on every call and audits blocks redacted", () => {
    const tmp = createTempMemory({ workspaceId: "ws-a" });
    try {
      const memory = tmp.memory;
      {
        assert.equal(
          memory.checkToolProhibition({ toolName: "bash", command: "git push --force" }).blocked,
          false,
        );
        memory.saveLayerConventions("bot", "- 不要 force push\n");
        const blocked = memory.checkToolProhibition(
          { toolName: "bash", command: "git push --force origin main" },
          { sessionId: "sess-1" },
        );
        assert.equal(blocked.blocked, true);
        assert.equal(blocked.layer, "bot");
        assert.match(blocked.message, /不要 force push/);
        const events = memory.listRecentEvents(10);
        const audit = events.find((e) => e.kind === "tool_prohibition_blocked");
        assert.ok(audit, "blocked verdict writes an audit event");
        assert.equal(audit.session_id, "sess-1");
        // Editing the file takes effect on the very next call.
        memory.saveLayerConventions("bot", "- 汇报先说结论。\n");
        assert.equal(
          memory.checkToolProhibition({ toolName: "bash", command: "git push --force" }).blocked,
          false,
        );
        // checkToolProhibition pure form agrees with the Memory method.
        assert.equal(
          checkToolProhibition({ bot: "- 不要 force push\n" }, { toolName: "bash", command: "git push -f" }).blocked,
          true,
        );
      }
    } finally {
      tmp.cleanup();
    }
  });
});
