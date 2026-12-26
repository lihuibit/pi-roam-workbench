// PR #10 backend: Workspace-first session model.
//  1. `createWorkspace` registers a Workspace with ZERO Bots, fully
//     usable (Agent Sessions included).
//  2. `createBot` binds an existing Workspace or creates one alongside
//     it, with the PR #9 rollback preserved on session-creation failure.
//  3. First-class Workspace Agent Sessions: create (real Pi Roam
//     session on the folder via the deterministic host name, NO Bot
//     compaction/memory), list, archive, hand off to a Bot.
//  4. Per-workspace `listWorkspaceSessions` powers the `显示 Bot 会话`
//     toggle: user Agent Sessions always; Bot Worker Sessions (with
//     source attribution) only when `showBotSessions` is on.
//  5. The UI-bridge wire dispatch for every new method.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { workbenchUiImplementation } from "../server.ts";
import { createTempWorkbench } from "./helpers.ts";

describe("PR #10: decoupled createWorkspace (0-Bot Workspace)", () => {
  it("registers a Workspace usable with zero Bots, Agent Sessions included", async () => {
    const tmp = createTempWorkbench();
    try {
      const ws = await tmp.server.createWorkspace({
        workspaceId: "ws-solo",
        name: "Solo",
        dir: tmp.projectDir,
      });
      assert.equal(ws.workspaceId, "ws-solo");
      const group = (await tmp.server.workbenchSnapshot()).workspaces.find(
        (candidate) => candidate.workspace.workspaceId === "ws-solo",
      );
      assert.ok(group);
      assert.deepEqual(group.bots, []);
      assert.deepEqual(group.agentSessions, []);

      const record = await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-solo",
        sessionRecordId: "as-solo",
        title: "Solo session",
      });
      assert.equal(record.status, "active");
      assert.ok(record.sessionId);
      const call = tmp.fakeHost.makeWorkspaceCalls.at(-1);
      assert.deepEqual(call, {
        name: "workbench-session-as-solo",
        model: null,
        location: tmp.projectDir,
        shared: false,
      });
      // Not a Bot session: no compaction was ever configured on it.
      assert.equal(tmp.fakeHost.agentFor(record.sessionId as string).calls.length, 0);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #10: decoupled createBot", () => {
  it("binds an existing Workspace without creating a new one", async () => {
    const tmp = createTempWorkbench();
    try {
      const view = await tmp.server.createBot({
        bot: { botId: "pm", name: "PM", workspaceId: "ws-a" },
      });
      assert.equal(view.bot.workspaceId, "ws-a");
      assert.ok(view.bot.sessionId);
      assert.equal(tmp.server.store.getBot("pm")?.workspaceId, "ws-a");
    } finally {
      tmp.cleanup();
    }
  });

  it("creates the Workspace alongside the Bot; id mismatch throws", async () => {
    const tmp = createTempWorkbench();
    try {
      const view = await tmp.server.createBot({
        bot: { botId: "dev-bot", name: "Dev", workspaceId: "ws-b" },
        workspace: { workspaceId: "ws-b", name: "B", dir: tmp.projectDir },
      });
      assert.ok(view.bot.sessionId);
      assert.equal(tmp.server.store.getWorkspace("ws-b")?.name, "B");
      await assert.rejects(
        () =>
          tmp.server.createBot({
            bot: { botId: "bad", name: "Bad", workspaceId: "ws-c" },
            workspace: { workspaceId: "ws-other", name: "C", dir: tmp.projectDir },
          }),
        /does not match/,
      );
      assert.equal(tmp.server.store.getBot("bad"), undefined);
    } finally {
      tmp.cleanup();
    }
  });

  it("rolls back Bot (+ just-created Workspace) on session failure; retry succeeds", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.fakeHost.makeWorkspaceError = new Error("host boom (test)");
      await assert.rejects(
        () =>
          tmp.server.createBot({
            bot: { botId: "roll", name: "Roll", workspaceId: "ws-roll" },
            workspace: { workspaceId: "ws-roll", name: "Roll WS", dir: tmp.projectDir },
          }),
        /host boom/,
      );
      assert.equal(tmp.server.store.getBot("roll"), undefined);
      assert.equal(tmp.server.store.getWorkspace("ws-roll"), undefined);

      // Pre-existing Workspace is kept; only the Bot row goes.
      await assert.rejects(
        () => tmp.server.createBot({ bot: { botId: "roll-2", name: "Roll2", workspaceId: "ws-a" } }),
        /host boom/,
      );
      assert.equal(tmp.server.store.getBot("roll-2"), undefined);
      assert.ok(tmp.server.store.getWorkspace("ws-a"));

      tmp.fakeHost.makeWorkspaceError = null;
      const retried = await tmp.server.createBot({
        bot: { botId: "roll", name: "Roll", workspaceId: "ws-roll" },
        workspace: { workspaceId: "ws-roll", name: "Roll WS", dir: tmp.projectDir },
      });
      assert.ok(retried.bot.sessionId);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #10: Workspace Agent Sessions", () => {
  it("create/list/archive, deterministic host name, failure removes the unbound row", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.fakeHost.makeWorkspaceError = new Error("host boom (test)");
      await assert.rejects(
        () =>
          tmp.server.createWorkspaceAgentSession({
            workspaceId: "ws-a",
            sessionRecordId: "as-fail",
            title: null,
          }),
        /host boom/,
      );
      assert.equal(tmp.server.store.getWorkspaceSession("as-fail"), undefined);

      tmp.fakeHost.makeWorkspaceError = null;
      const one = await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-a",
        sessionRecordId: "as-one",
        title: "First",
      });
      await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-a",
        sessionRecordId: "as-two",
        title: null,
      });
      assert.equal(one.title, "First");
      // A Workspace with Agent Sessions cannot be removed.
      assert.throws(() => tmp.server.store.removeWorkspace("ws-a"), /Agent Sessions|still has/);

      const listed = await tmp.server.listWorkspaceSessions("ws-a", false);
      assert.deepEqual(
        listed.map((item) => [item.kind, item.recordId, item.title, item.sourceBotId]),
        [
          ["agent", "as-one", "First", null],
          ["agent", "as-two", "as-two", null],
        ],
      );

      const archived = await tmp.server.archiveWorkspaceAgentSession("as-one");
      assert.equal(archived.status, "archived");
      const after = await tmp.server.listWorkspaceSessions("ws-a", false);
      assert.deepEqual(
        after.map((item) => item.recordId),
        ["as-two"],
      );
      await assert.rejects(() => tmp.server.archiveWorkspaceAgentSession("as-missing"), /Unknown workspace session/);
    } finally {
      tmp.cleanup();
    }
  });

  it("reuses a host session found by the deterministic name (crash-retry safe)", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.fakeHost.sessionsByName.set("workbench-session-as-pre", "sess-pre");
      const callsBefore = tmp.fakeHost.makeWorkspaceCalls.length;
      const record = await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-a",
        sessionRecordId: "as-pre",
        title: null,
      });
      assert.equal(record.sessionId, "sess-pre");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, callsBefore);
    } finally {
      tmp.cleanup();
    }
  });

  it("never gets Bot memory/compaction: botHeader refuses it, no session-agent calls", async () => {
    const tmp = createTempWorkbench();
    try {
      const record = await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-a",
        sessionRecordId: "as-plain",
        title: null,
      });
      const sessionId = record.sessionId as string;
      assert.equal(tmp.fakeHost.agentFor(sessionId).calls.length, 0);
      await assert.rejects(() => tmp.server.botHeader(sessionId), /Unknown|not a Bot/i);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #10: per-workspace session list + Show Bot sessions toggle", () => {
  it("Worker sessions appear only with showBotSessions, with source Bot attribution", async () => {
    const tmp = createTempWorkbench();
    try {
      await tmp.server.createBot({ bot: { botId: "pm", name: "PM", workspaceId: "ws-a" } });
      const bot = tmp.server.store.getBot("pm");
      assert.ok(bot?.sessionId);
      const exec = await tmp.server.delegateToAgent(bot.sessionId as string, {
        role: "dev",
        brief: "toggle probe work",
      });
      await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-a",
        sessionRecordId: "as-user",
        title: "Mine",
      });

      const off = await tmp.server.listWorkspaceSessions("ws-a", false);
      assert.deepEqual(
        off.map((item) => item.kind),
        ["agent"],
      );

      const on = await tmp.server.listWorkspaceSessions("ws-a", true);
      const worker = on.find((item) => item.kind === "worker");
      assert.ok(worker);
      assert.equal(worker.sourceBotId, "pm");
      assert.equal(worker.sourceBotName, "PM");
      assert.equal(worker.execId, exec.execId);
      assert.equal(worker.role, "dev");
      assert.equal(worker.sessionId, exec.execSession);
      assert.ok(on.some((item) => item.kind === "agent" && item.recordId === "as-user"));
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #10: hand off an Agent Session to a Bot", () => {
  it("explicit Bot: marks the record, audits memory, sends exactly one control message", async () => {
    const tmp = createTempWorkbench();
    try {
      await tmp.server.createBot({ bot: { botId: "pm", name: "PM", workspaceId: "ws-a" } });
      await tmp.server.createBot({ bot: { botId: "qa", name: "QA", workspaceId: "ws-a" } });
      await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-a",
        sessionRecordId: "as-hand",
        title: "Handoff probe",
      });
      const result = await tmp.server.handOffAgentSessionToBot({
        sessionRecordId: "as-hand",
        botId: "qa",
      });
      assert.equal(result.botId, "qa");
      assert.equal(result.botName, "QA");
      assert.equal(result.session.handedOffToBotId, "qa");
      const qaSession = tmp.server.store.getBot("qa")?.sessionId as string;
      const control = tmp.fakeHost.controlFor(qaSession);
      const placed = control.inputsWithRequestId("handoff:as-hand:qa");
      assert.equal(placed.length, 1);
      assert.deepEqual(placed[0]?.author, { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" });
      assert.match(placed[0]?.text ?? "", /Handoff probe/);
    } finally {
      tmp.cleanup();
    }
  });

  it("no botId falls back to the first Bot bound to the workspace; no Bot at all throws", async () => {
    const tmp = createTempWorkbench();
    try {
      await tmp.server.createWorkspace({
        workspaceId: "ws-empty",
        name: "Empty",
        dir: tmp.projectDir,
      });
      await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-empty",
        sessionRecordId: "as-lonely",
        title: null,
      });
      await assert.rejects(
        () => tmp.server.handOffAgentSessionToBot({ sessionRecordId: "as-lonely", botId: null }),
        /No Bot bound to workspace ws-empty/,
      );

      await tmp.server.createBot({ bot: { botId: "only", name: "Only", workspaceId: "ws-a" } });
      await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-a",
        sessionRecordId: "as-auto",
        title: null,
      });
      const result = await tmp.server.handOffAgentSessionToBot({ sessionRecordId: "as-auto", botId: null });
      assert.equal(result.botId, "only");
    } finally {
      tmp.cleanup();
    }
  });

  it("archived sessions and unknown Bots are refused", async () => {
    const tmp = createTempWorkbench();
    try {
      await tmp.server.createBot({ bot: { botId: "pm", name: "PM", workspaceId: "ws-a" } });
      await tmp.server.createWorkspaceAgentSession({
        workspaceId: "ws-a",
        sessionRecordId: "as-arch",
        title: null,
      });
      await assert.rejects(
        () => tmp.server.handOffAgentSessionToBot({ sessionRecordId: "as-arch", botId: "nope" }),
        /Unknown bot/,
      );
      await tmp.server.archiveWorkspaceAgentSession("as-arch");
      await assert.rejects(
        () => tmp.server.handOffAgentSessionToBot({ sessionRecordId: "as-arch", botId: "pm" }),
        /archived/,
      );
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #10: UI bridge wire dispatch for the new methods", () => {
  it("create/list/archive/handoff/cancelDelegation dispatch by bot id", async () => {
    const tmp = createTempWorkbench();
    try {
      const ui = workbenchUiImplementation(tmp.server);
      const ws = (await ui["createWorkspace"]!(
        { input: { workspaceId: "ws-ui", name: "UI", dir: tmp.projectDir } },
        {},
      )) as { workspaceId: string };
      assert.equal(ws.workspaceId, "ws-ui");
      const botView = (await ui["createBot"]!(
        { input: { bot: { botId: "ui-bot", name: "UI Bot", workspaceId: "ws-ui", mainModel: "main-model" } } },
        {},
      )) as { bot: { botId: string; sessionId: string | null } };
      assert.ok(botView.bot.sessionId);
      const record = (await ui["createWorkspaceAgentSession"]!(
        { input: { workspaceId: "ws-ui", sessionRecordId: "as-ui", title: "UI session" } },
        {},
      )) as { sessionRecordId: string };
      assert.equal(record.sessionRecordId, "as-ui");
      const listed = (await ui["listWorkspaceSessions"]!(
        { workspaceId: "ws-ui", showBotSessions: true },
        {},
      )) as { kind: string }[];
      assert.equal(listed[0]?.kind, "agent");
      const handed = (await ui["handOffAgentSessionToBot"]!(
        { input: { sessionRecordId: "as-ui", botId: "ui-bot" } },
        {},
      )) as { botId: string };
      assert.equal(handed.botId, "ui-bot");

      const exec = await tmp.server.delegateToAgent(botView.bot.sessionId as string, {
        role: "review",
        brief: "cancel probe",
      });
      const cancelled = (await ui["cancelDelegation"]!(
        { botId: "ui-bot", execId: exec.execId },
        {},
      )) as { execId: string; status: string };
      assert.equal(cancelled.execId, exec.execId);
      assert.equal(cancelled.status, "cancelled");

      const archived = (await ui["archiveWorkspaceAgentSession"]!(
        { sessionRecordId: "as-ui" },
        {},
      )) as { status: string };
      assert.equal(archived.status, "archived");
    } finally {
      tmp.cleanup();
    }
  });
});
