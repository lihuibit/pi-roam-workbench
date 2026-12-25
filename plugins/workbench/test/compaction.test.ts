import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { WorkbenchServer } from "../server.ts";
import { createTempWorkbench } from "./helpers.ts";

const pluginDir = fileURLToPath(new URL("../", import.meta.url));

describe("setCompaction({ enabled: false }) on the session agent", () => {
  it("disables automatic compaction immediately after Bot session creation", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a" });
      const bot = await tmp.server.ensureBotSession("planner");
      assert.equal(bot.sessionId, "sess-1");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 1);

      const agent = tmp.fakeHost.agentFor("sess-1");
      assert.deepEqual(agent.calls, [{ enabled: false }]);

      // Re-ensuring a bound session does not recreate it, but re-applies
      // the setting idempotently through the agent.
      const again = await tmp.server.ensureBotSession("planner");
      assert.equal(again.sessionId, "sess-1");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 1);
      assert.deepEqual(agent.calls, [{ enabled: false }, { enabled: false }]);
    } finally {
      tmp.cleanup();
    }
  });

  it("re-applies setCompaction on startup recovery after a restart", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a" });
      const bot = await tmp.server.ensureBotSession("planner");
      assert.equal(bot.sessionId, "sess-1");
      const agent = tmp.fakeHost.agentFor("sess-1");
      assert.equal(agent.calls.length, 1);
      tmp.server.close();

      const restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      try {
        assert.deepEqual(await restarted.startupRecovery, ["sess-1"]);
        assert.equal(agent.calls.length, 2, "restart recovery must disable auto-compaction again");
        assert.deepEqual(agent.calls[1], { enabled: false });
        assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 1, "recovery must not recreate sessions");

        assert.deepEqual(await restarted.recoverBotSessionsOnStartup(), ["sess-1"]);
        assert.equal(agent.calls.length, 3);
      } finally {
        restarted.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("startup recovery covers pre-bound Bots with a sessionId, skipping unbound ones", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.server.store.registerBot({
        botId: "bound",
        name: "Bound",
        workspaceId: "ws-a",
        sessionId: "sess-prebound",
      });
      tmp.server.store.registerBot({ botId: "unbound", name: "Unbound", workspaceId: "ws-a" });
      tmp.server.close();

      const restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      try {
        assert.deepEqual(await restarted.startupRecovery, ["sess-prebound"]);
        assert.deepEqual(tmp.fakeHost.agentFor("sess-prebound").calls, [{ enabled: false }]);
        assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 0);
      } finally {
        restarted.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("never uses the durable conversation configuration path", () => {
    for (const file of ["server.ts", "worker.ts", "host.ts"]) {
      const source = readFileSync(`${pluginDir}${file}`, "utf8");
      assert.ok(!/\.configure\s*\(/.test(source), `${file} must not call any configure method`);
      assert.ok(!source.includes("Conversation.configure"), `${file} must not use Conversation.configure`);
    }
    const server = readFileSync(`${pluginDir}server.ts`, "utf8");
    assert.match(server, /setCompaction\(\{ enabled: false \}\)/);
  });
});
