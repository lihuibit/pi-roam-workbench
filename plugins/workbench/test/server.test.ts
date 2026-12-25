import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { MakeWorkspaceInput, SessionHost } from "../host.ts";
import { WorkbenchServer } from "../server.ts";

function createTempServer(sessionHost?: SessionHost) {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-server-"));
  const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-proj-"));
  const server = new WorkbenchServer({ dataDir, ...(sessionHost ? { sessionHost } : {}) });
  server.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: projectDir });
  return {
    server,
    dataDir,
    projectDir,
    cleanup: () => {
      try {
        server.close();
      } catch {
        // already closed
      }
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    },
  };
}

function makeHost(respond: (input: MakeWorkspaceInput, call: number) => string) {
  const calls: MakeWorkspaceInput[] = [];
  return {
    calls,
    host: {
      async makeWorkspace(input: MakeWorkspaceInput): Promise<{ sessionId: string }> {
        calls.push(input);
        return { sessionId: respond(input, calls.length) };
      },
    },
  };
}

describe("bot session creation via the injected host adapter", () => {
  it("creates a session workspace once (shared: false) and binds it idempotently", async () => {
    const { host, calls } = makeHost(() => "sess-planner-1");
    const tmp = createTempServer(host);
    try {
      tmp.server.store.registerBot({
        botId: "planner",
        name: "Planner",
        workspaceId: "ws-a",
        mainModel: "main-model",
      });

      const first = await tmp.server.ensureBotSession("planner");
      assert.equal(first.sessionId, "sess-planner-1");
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], {
        name: "Planner",
        model: "main-model",
        location: tmp.projectDir,
        shared: false,
      });

      const second = await tmp.server.ensureBotSession("planner");
      assert.equal(second.sessionId, "sess-planner-1");
      assert.equal(calls.length, 1, "second ensure must not call makeWorkspace again");

      // Concurrent ensures share the single creation too.
      tmp.server.store.registerBot({ botId: "reviewer", name: "Reviewer", workspaceId: "ws-a" });
      const [a, b] = await Promise.all([
        tmp.server.ensureBotSession("reviewer"),
        tmp.server.ensureBotSession("reviewer"),
      ]);
      assert.equal(a.sessionId, b.sessionId);
      assert.equal(calls.length, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("persists the bound session across restart without recreating it", async () => {
    const { host, calls } = makeHost(() => "sess-durable");
    const tmp = createTempServer(host);
    try {
      tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a" });
      await tmp.server.ensureBotSession("planner");
      assert.equal(calls.length, 1);
      tmp.server.close();

      const restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: host });
      try {
        const bot = await restarted.ensureBotSession("planner");
        assert.equal(bot.sessionId, "sess-durable");
        assert.equal(calls.length, 1, "restart must reuse the bound session, not create a duplicate");
      } finally {
        restarted.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("returns an already-bound session without a host, and fails clearly without one", async () => {
    const tmp = createTempServer();
    try {
      tmp.server.store.registerBot({
        botId: "bound",
        name: "Bound",
        workspaceId: "ws-a",
        sessionId: "sess-prebound",
      });
      const bound = await tmp.server.ensureBotSession("bound");
      assert.equal(bound.sessionId, "sess-prebound");

      tmp.server.store.registerBot({ botId: "unbound", name: "Unbound", workspaceId: "ws-a" });
      await assert.rejects(() => tmp.server.ensureBotSession("unbound"), /No session host configured/);
      await assert.rejects(() => tmp.server.ensureBotSession("missing"), /Unknown bot/);
    } finally {
      tmp.cleanup();
    }
  });

  it("does not bind an invalid session id returned by the host", async () => {
    const { host, calls } = makeHost((_input, call) => (call === 1 ? "  " : "sess-retry"));
    const tmp = createTempServer(host);
    try {
      tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a" });
      await assert.rejects(() => tmp.server.ensureBotSession("planner"), /invalid \(empty\) session id/);
      assert.equal(tmp.server.store.getBot("planner")?.sessionId, null);

      const retried = await tmp.server.ensureBotSession("planner");
      assert.equal(retried.sessionId, "sess-retry");
      assert.equal(calls.length, 2);
    } finally {
      tmp.cleanup();
    }
  });

  it("rejects an undefined session id returned by the host", async () => {
    const tmp = createTempServer({
      async makeWorkspace() {
        return { sessionId: undefined } as unknown as { sessionId: string };
      },
    });
    try {
      tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a" });
      await assert.rejects(() => tmp.server.ensureBotSession("planner"), /invalid \(empty\) session id/);
      assert.equal(tmp.server.store.getBot("planner")?.sessionId, null);
    } finally {
      tmp.cleanup();
    }
  });

  it("preserves the first-bound session when two instances race (CAS)", async () => {
    const { host: fastHost } = makeHost(() => "sess-fast");
    let releaseSlow: ((value: { sessionId: string }) => void) | undefined;
    const slowHost: SessionHost = {
      makeWorkspace: () =>
        new Promise<{ sessionId: string }>((resolvePromise) => {
          releaseSlow = resolvePromise;
        }),
    };
    const tmp = createTempServer(slowHost);
    const racing = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: fastHost });
    try {
      tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a" });

      // Slow instance starts creation; fast instance binds first.
      const slowEnsure = tmp.server.ensureBotSession("planner");
      const fast = await racing.ensureBotSession("planner");
      assert.equal(fast.sessionId, "sess-fast");

      // Slow host finally returns a different id: CAS must keep the first bind.
      releaseSlow?.({ sessionId: "sess-slow" });
      const slow = await slowEnsure;
      assert.equal(slow.sessionId, "sess-fast");
      assert.equal(tmp.server.store.getBot("planner")?.sessionId, "sess-fast");
    } finally {
      racing.close();
      tmp.cleanup();
    }
  });
});
