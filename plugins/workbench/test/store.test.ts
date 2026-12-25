import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createTempStore, reopenStore } from "./helpers.ts";

function readTreeText(root: string): string {
  let text = "";
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      text += readTreeText(path);
    } else if (entry.isFile()) {
      text += readFileSync(path, "utf8");
    }
  }
  return text;
}

describe("workspace registry (M1)", () => {
  it("registers, gets, lists, and updates a workspace", () => {
    const tmp = createTempStore();
    try {
      const registered = tmp.store.registerWorkspace({
        workspaceId: "tcsgw-td5",
        name: "TCSGW TD5",
        dir: tmp.projectDir,
        defaultDevModel: "dev-model",
        defaultReviewModel: "review-model",
      });
      assert.equal(registered.workspaceId, "tcsgw-td5");
      assert.equal(registered.dir, tmp.projectDir);
      assert.equal(registered.defaultDevModel, "dev-model");
      assert.equal(registered.defaultReviewModel, "review-model");
      assert.equal(registered.agentsMdPath, null);
      assert.deepEqual(tmp.store.getWorkspace("tcsgw-td5"), registered);
      assert.deepEqual(
        tmp.store.listWorkspaces().map((w) => w.workspaceId),
        ["tcsgw-td5"],
      );

      const updated = tmp.store.updateWorkspace("tcsgw-td5", {
        name: "TD5 renamed",
        defaultDevModel: null,
      });
      assert.equal(updated.name, "TD5 renamed");
      assert.equal(updated.defaultDevModel, null);
      assert.equal(updated.defaultReviewModel, "review-model");

      assert.throws(
        () => tmp.store.registerWorkspace({ workspaceId: "tcsgw-td5", name: "dup", dir: tmp.projectDir }),
        /already registered/,
      );
      assert.throws(() => tmp.store.updateWorkspace("missing", { name: "x" }), /Unknown workspace/);
    } finally {
      tmp.cleanup();
    }
  });

  it("persists across close/reopen (simulated restart)", () => {
    const tmp = createTempStore();
    try {
      tmp.store.registerWorkspace({
        workspaceId: "ws-a",
        name: "A",
        dir: tmp.projectDir,
        defaultDevModel: "m1",
      });
      tmp.store.close();

      const reopened = reopenStore(tmp.dataDir);
      try {
        const found = reopened.getWorkspace("ws-a");
        assert.equal(found?.name, "A");
        assert.equal(found?.defaultDevModel, "m1");
        assert.equal(found?.defaultReviewModel, null);
      } finally {
        reopened.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("records AGENTS.md path when present, null when absent, and never copies its contents", () => {
    const tmp = createTempStore();
    const sentinel = "AGENTS_SECRET_SENTINEL_7f3a9c";
    try {
      const absent = tmp.store.registerWorkspace({
        workspaceId: "ws-plain",
        name: "Plain",
        dir: tmp.dataDir,
      });
      assert.equal(absent.agentsMdPath, null);

      writeFileSync(join(tmp.projectDir, "AGENTS.md"), `# Rules\n${sentinel}\n`);
      const present = tmp.store.registerWorkspace({
        workspaceId: "ws-agents",
        name: "With agents",
        dir: tmp.projectDir,
      });
      assert.equal(present.agentsMdPath, join(tmp.projectDir, "AGENTS.md"));

      // Contents never reach the registry or any memory layer file.
      assert.ok(!readTreeText(tmp.dataDir).includes(sentinel), "AGENTS.md content leaked into the data dir");
      assert.ok(
        !readFileSync(tmp.store.databasePath, "utf8").includes(sentinel),
        "AGENTS.md content leaked into the registry database",
      );

      // Moving the workspace re-probes; reopening re-probes too.
      const moved = tmp.store.updateWorkspace("ws-plain", { name: "Plain" });
      assert.equal(moved.agentsMdPath, null);
      tmp.store.close();
      const reopened = reopenStore(tmp.dataDir);
      try {
        assert.equal(reopened.getWorkspace("ws-agents")?.agentsMdPath, join(tmp.projectDir, "AGENTS.md"));
        assert.equal(reopened.getWorkspace("ws-plain")?.agentsMdPath, null);
      } finally {
        reopened.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("re-probes on update to a directory that has AGENTS.md", () => {
    const tmp = createTempStore();
    try {
      writeFileSync(join(tmp.projectDir, "AGENTS.md"), "rules\n");
      tmp.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: tmp.dataDir });
      assert.equal(tmp.store.getWorkspace("ws-a")?.agentsMdPath, null);
      const updated = tmp.store.updateWorkspace("ws-a", { dir: tmp.projectDir });
      assert.equal(updated.agentsMdPath, join(tmp.projectDir, "AGENTS.md"));
    } finally {
      tmp.cleanup();
    }
  });
});

describe("bot registry (M2)", () => {
  it("registers a bot bound to a workspace and persists across reopen", () => {
    const tmp = createTempStore();
    try {
      tmp.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: tmp.projectDir });
      const bot = tmp.store.registerBot({
        botId: "planner",
        name: "Planner",
        role: "planning and delegation",
        workspaceId: "ws-a",
        mainModel: "main-model",
        reflectModel: "reflect-model",
      });
      assert.equal(bot.workspaceId, "ws-a");
      assert.equal(bot.sessionId, null);
      assert.equal(bot.role, "planning and delegation");

      tmp.store.close();
      const reopened = reopenStore(tmp.dataDir);
      try {
        const found = reopened.getBot("planner");
        assert.equal(found?.mainModel, "main-model");
        assert.equal(found?.reflectModel, "reflect-model");
        assert.deepEqual(
          reopened.listBots().map((b) => b.botId),
          ["planner"],
        );
      } finally {
        reopened.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("validates workspace binding on register and update", () => {
    const tmp = createTempStore();
    try {
      assert.throws(
        () => tmp.store.registerBot({ botId: "planner", name: "P", workspaceId: "missing" }),
        /Unknown workspace/,
      );
      tmp.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: tmp.projectDir });
      tmp.store.registerWorkspace({ workspaceId: "ws-b", name: "B", dir: tmp.projectDir });
      tmp.store.registerBot({ botId: "planner", name: "P", workspaceId: "ws-a" });

      assert.throws(() => tmp.store.updateBot("planner", { workspaceId: "missing" }), /Unknown workspace/);
      const rebound = tmp.store.updateBot("planner", { workspaceId: "ws-b", role: "reviewer" });
      assert.equal(rebound.workspaceId, "ws-b");
      assert.equal(rebound.role, "reviewer");
    } finally {
      tmp.cleanup();
    }
  });

  it("binds the three-layer directories and isolates each bot's private directory", () => {
    const tmp = createTempStore();
    try {
      tmp.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: tmp.projectDir });
      tmp.store.registerBot({ botId: "planner", name: "P", workspaceId: "ws-a" });
      tmp.store.registerBot({ botId: "reviewer", name: "R", workspaceId: "ws-a" });

      assert.equal(tmp.store.globalDir(), join(tmp.dataDir, "global"));
      assert.equal(tmp.store.workspaceDir("ws-a"), join(tmp.dataDir, "workspaces", "ws-a"));
      assert.equal(tmp.store.botDir("planner"), join(tmp.dataDir, "bots", "planner"));

      for (const dir of [
        tmp.store.globalDir(),
        tmp.store.workspaceDir("ws-a"),
        tmp.store.botDir("planner"),
        tmp.store.botDir("reviewer"),
      ]) {
        assert.ok(statSync(dir).isDirectory(), `${dir} should exist`);
      }

      const plannerDir = tmp.store.botDir("planner");
      const reviewerDir = tmp.store.botDir("reviewer");
      assert.notEqual(plannerDir, reviewerDir);
      assert.ok(!reviewerDir.startsWith(`${plannerDir}/`), "one bot's dir must not contain another's");
      assert.ok(!plannerDir.startsWith(`${reviewerDir}/`), "one bot's dir must not contain another's");
      assert.ok(existsSync(join(plannerDir, "..", "reviewer")), "siblings stay under bots/");
      assert.equal(join(plannerDir, ".."), join(tmp.dataDir, "bots"));
    } finally {
      tmp.cleanup();
    }
  });

  it("rejects path-traversal and malformed ids", () => {
    const tmp = createTempStore();
    try {
      tmp.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: tmp.projectDir });
      const badIds = ["../evil", "..", ".", "a/b", "a\\b", "/abs/path", ".hidden", "a.b", "", "a b", "-lead-dash"];
      for (const bad of badIds) {
        assert.throws(
          () => tmp.store.registerWorkspace({ workspaceId: bad, name: "X", dir: tmp.projectDir }),
          /Invalid workspaceId/,
          `workspaceId ${JSON.stringify(bad)}`,
        );
        assert.throws(
          () => tmp.store.registerBot({ botId: bad, name: "X", workspaceId: "ws-a" }),
          /Invalid botId/,
          `botId ${JSON.stringify(bad)}`,
        );
        assert.throws(() => tmp.store.botDir(bad), /Invalid botId/, `botDir ${JSON.stringify(bad)}`);
        assert.throws(
          () => tmp.store.workspaceDir(bad),
          /Invalid workspaceId/,
          `workspaceDir ${JSON.stringify(bad)}`,
        );
      }
      // Nothing escaped the data directory.
      assert.deepEqual(
        readdirSync(tmp.dataDir).sort(),
        ["bots", "global", "registry.sqlite", "registry.sqlite-shm", "registry.sqlite-wal", "workspaces"].filter(
          (name) => existsSync(join(tmp.dataDir, name)),
        ).sort(),
      );
      assert.ok(!existsSync(join(tmp.dataDir, "..", "evil")));
    } finally {
      tmp.cleanup();
    }
  });

  it("removes bots, then the workspace they were bound to", () => {
    const tmp = createTempStore();
    try {
      tmp.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: tmp.projectDir });
      tmp.store.registerBot({ botId: "planner", name: "P", workspaceId: "ws-a" });

      assert.throws(() => tmp.store.removeWorkspace("ws-a"), /still has Bots bound/);
      tmp.store.removeBot("planner");
      assert.equal(tmp.store.getBot("planner"), undefined);
      tmp.store.removeWorkspace("ws-a");
      assert.equal(tmp.store.getWorkspace("ws-a"), undefined);
      assert.throws(() => tmp.store.removeBot("planner"), /Unknown bot/);
    } finally {
      tmp.cleanup();
    }
  });

  it("binds a session id via CAS, preserving an already-bound id, and clears via update", () => {
    const tmp = createTempStore();
    try {
      tmp.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: tmp.projectDir });
      tmp.store.registerBot({ botId: "planner", name: "P", workspaceId: "ws-a", sessionId: "sess-0" });
      assert.equal(tmp.store.getBot("planner")?.sessionId, "sess-0");

      // CAS: an already-bound session is never overwritten by a later bind.
      assert.equal(tmp.store.bindBotSessionId("planner", "sess-1").sessionId, "sess-0");
      assert.equal(tmp.store.getBot("planner")?.sessionId, "sess-0");
      assert.throws(() => tmp.store.bindBotSessionId("planner", "  "), /sessionId/);

      // Explicit rebind goes through updateBot: clear, then bind again.
      assert.equal(tmp.store.updateBot("planner", { sessionId: null }).sessionId, null);
      assert.equal(tmp.store.bindBotSessionId("planner", "sess-1").sessionId, "sess-1");
      assert.equal(tmp.store.getBot("planner")?.sessionId, "sess-1");
    } finally {
      tmp.cleanup();
    }
  });
});
