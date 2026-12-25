import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { DelegationView } from "../contract.ts";
import { WorkbenchServer } from "../server.ts";
import { BotWorker } from "../worker.ts";
import {
  FakeConversation,
  FakeHarness,
  callTool,
  createTempWorkbench,
  extensionTool,
  openSeedMemory,
  type TempWorkbench,
} from "./helpers.ts";

async function setupBot(
  tmp: TempWorkbench,
  botId = "planner",
  opts: { mainModel?: string | null } = {},
): Promise<{ botSession: string }> {
  tmp.server.store.registerBot({
    botId,
    name: botId,
    workspaceId: "ws-a",
    ...(opts.mainModel !== undefined ? { mainModel: opts.mainModel } : {}),
  });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  return { botSession: bot.sessionId };
}

function agentRunEpisodes(tmp: TempWorkbench, botId = "planner") {
  const seed = openSeedMemory(tmp.dataDir, botId, "ws-a");
  try {
    return seed.listEpisodes({ botId, limit: 50 }).filter((episode) => episode.kind === "agent_run");
  } finally {
    seed.close();
  }
}

describe("bot-to-agent delegation (PR-5)", () => {
  it("full flow: delegate -> check -> reconcile -> concise anchored delivery exactly once", async () => {
    const tmp = createTempWorkbench();
    try {
      tmp.server.store.updateWorkspace("ws-a", { defaultDevModel: "dev-model", defaultReviewModel: "review-model" });
      const { botSession } = await setupBot(tmp, "planner", { mainModel: "main-model" });
      assert.equal(botSession, "sess-1");

      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "Fix the port mirror counter" });
      assert.equal(view.status, "running");
      assert.equal(view.execSession, "sess-2");
      assert.equal(view.requestId, view.execId);
      assert.equal(view.delivered, false);
      assert.match(view.briefAnchor, /^\[#e\d+\]$/);
      assert.equal(view.resultAnchor, null);

      // makeWorkspace bound to the target workspace dir with the role-default model.
      assert.deepEqual(tmp.fakeHost.makeWorkspaceCalls[1], {
        name: view.execId,
        model: "dev-model",
        location: tmp.projectDir,
        shared: false,
      });
      const execControl = tmp.fakeHost.controlFor("sess-2");
      assert.equal(execControl.inputs.length, 1);
      assert.equal(execControl.inputs[0]?.requestId, view.execId);
      assert.equal(execControl.inputs[0]?.text, "Fix the port mirror counter");
      assert.deepEqual(execControl.inputs[0]?.author, { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" });

      const checked = await tmp.server.checkDelegation(botSession, { execId: view.execId });
      assert.equal(checked.delegation?.execId, view.execId);
      assert.equal(checked.delegation?.status, "running");
      const listed = await tmp.server.checkDelegation(botSession, {});
      assert.deepEqual(listed.delegations.map((entry) => entry.execId), [view.execId]);

      execControl.setAnswerText("Done: counter fixed, tests pass");
      const sweep = await tmp.server.reconcileDelegations();
      assert.equal(sweep.scanned, 1);
      assert.equal(sweep.outcomes[0]?.status, "done");
      assert.equal(sweep.outcomes[0]?.delivered, true);

      const after = await tmp.server.checkDelegation(botSession, { execId: view.execId });
      assert.equal(after.delegation?.status, "done");
      assert.equal(after.delegation?.delivered, true);
      assert.match(after.delegation?.resultAnchor ?? "", /^\[#e\d+\]$/);
      assert.match(after.delegation?.summary ?? "", /Done: counter fixed/);

      // Exactly one delivery to the Bot, concise with anchor + exec session, deduped by requestId.
      const botControl = tmp.fakeHost.controlFor(botSession);
      const deliveries = botControl.inputsWithRequestId(`result:${view.execId}`);
      assert.equal(deliveries.length, 1);
      assert.match(deliveries[0]?.text ?? "", new RegExp(`Delegation ${view.execId} done`));
      assert.match(deliveries[0]?.text ?? "", /\[#e\d+\]/);
      assert.match(deliveries[0]?.text ?? "", /Exec session: sess-2/);
      assert.match(deliveries[0]?.text ?? "", /Done: counter fixed, tests pass/);

      const episodes = agentRunEpisodes(tmp);
      assert.equal(episodes.length, 1);
      assert.equal(episodes[0]?.start_event_id, view.briefEvent);

      // Second sweep: nothing scanned, nothing re-delivered.
      const again = await tmp.server.reconcileDelegations();
      assert.equal(again.scanned, 0);
      assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 1);
      assert.equal(botControl.sendCalls.filter((call) => call.requestId === `result:${view.execId}`).length, 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("model resolution: explicit > workspace role default > bot main model", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp, "planner", { mainModel: "main-model" });
      // No workspace defaults: dev and research fall back to the Bot main model.
      const dev = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "dev work" });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "main-model");
      const explicit = await tmp.server.delegateToAgent(botSession, {
        role: "dev",
        brief: "explicit work",
        model: "chosen-model",
      });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "chosen-model");

      tmp.server.store.updateWorkspace("ws-a", { defaultReviewModel: "review-model" });
      const review = await tmp.server.delegateToAgent(botSession, { role: "review", brief: "review work" });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "review-model");
      assert.ok(dev.execId && explicit.execId && review.execId);
    } finally {
      tmp.cleanup();
    }
  });

  it("validation rejects bad role/brief/workspace/session before any persistence", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      await assert.rejects(
        () => tmp.server.delegateToAgent(botSession, { role: "bogus" as never, brief: "x" }),
        /Invalid delegation role/,
      );
      await assert.rejects(
        () => tmp.server.delegateToAgent(botSession, { role: "dev", brief: "   " }),
        /non-empty brief/,
      );
      await assert.rejects(
        () => tmp.server.delegateToAgent(botSession, { role: "dev", brief: "x", workspaceId: "ws-missing" }),
        /Unknown workspace/,
      );
      await assert.rejects(
        () => tmp.server.delegateToAgent("sess-nope", { role: "dev", brief: "x" }),
        /Unknown bot session/,
      );
      const listed = await tmp.server.checkDelegation(botSession, {});
      assert.deepEqual(listed.delegations, [], "validation failures persist nothing");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 1, "only the Bot session was created");
    } finally {
      tmp.cleanup();
    }
  });

  it("crash in creating before makeWorkspace: restart recovers with one session and one send", async () => {
    const tmp = createTempWorkbench();
    let restarted: WorkbenchServer | undefined;
    try {
      const { botSession } = await setupBot(tmp);
      tmp.fakeHost.makeWorkspaceError = new Error("host down");
      const stuck = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "recover me" });
      assert.equal(stuck.status, "creating");
      assert.equal(stuck.execSession, null);
      assert.match(stuck.error ?? "", /host down/);
      tmp.fakeHost.makeWorkspaceError = null;

      tmp.server.close();
      restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      await restarted.startupRecovery;

      const recovered = (await restarted.checkDelegation(botSession, { execId: stuck.execId })).delegation;
      assert.equal(recovered?.status, "running");
      assert.ok(recovered?.execSession);
      const execControl = tmp.fakeHost.controlFor(recovered.execSession ?? "");
      assert.equal(execControl.inputsWithRequestId(stuck.execId).length, 1, "brief placed exactly once after recovery");
      assert.equal(execControl.inputs[0]?.text, "recover me");
      // Bot session (1) + failed attempt (1) + recovery creation (1); no duplicate beyond the retry.
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 3);
    } finally {
      restarted?.close();
      tmp.cleanup();
    }
  });

  it("crash after makeWorkspace before send: restart re-sends with same requestId, no duplicate session", async () => {
    const tmp = createTempWorkbench();
    let restarted: WorkbenchServer | undefined;
    try {
      const { botSession } = await setupBot(tmp);
      const execControl = tmp.fakeHost.controlFor("sess-2");
      execControl.sendError = new Error("send down");
      const stuck = await tmp.server.delegateToAgent(botSession, { role: "research", brief: "research brief" });
      assert.equal(stuck.status, "creating");
      assert.equal(stuck.execSession, "sess-2", "the created session is persisted before dispatch");
      assert.match(stuck.error ?? "", /send down/);
      execControl.sendError = null;

      tmp.server.close();
      restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      await restarted.startupRecovery;

      const recovered = (await restarted.checkDelegation(botSession, { execId: stuck.execId })).delegation;
      assert.equal(recovered?.status, "running");
      assert.equal(recovered?.execSession, "sess-2");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, 2, "recovery must not create a duplicate session");
      assert.equal(execControl.sendCalls.filter((call) => call.requestId === stuck.execId).length, 2, "send retried");
      assert.equal(execControl.inputsWithRequestId(stuck.execId).length, 1, "but placed exactly once (requestId dedupe)");
    } finally {
      restarted?.close();
      tmp.cleanup();
    }
  });

  it("crash in running: restart reconciles to done and delivers exactly once", async () => {
    const tmp = createTempWorkbench();
    let restarted: WorkbenchServer | undefined;
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "long work" });
      tmp.fakeHost.controlFor(view.execSession ?? "").setAnswerText("Finished after the crash");

      tmp.server.close();
      restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      await restarted.startupRecovery;

      const after = (await restarted.checkDelegation(botSession, { execId: view.execId })).delegation;
      assert.equal(after?.status, "done");
      assert.equal(after?.delivered, true);
      const botControl = tmp.fakeHost.controlFor(botSession);
      assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 1);
      assert.equal(agentRunEpisodes(tmp).length, 1);

      const again = await restarted.reconcileDelegations();
      assert.equal(again.scanned, 0);
      assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 1);
    } finally {
      restarted?.close();
      tmp.cleanup();
    }
  });

  it("crash after done (delivered=0) / failed delivery: restart delivers once with result:<exec> key", async () => {
    const tmp = createTempWorkbench();
    let restarted: WorkbenchServer | undefined;
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "deliver me" });
      tmp.fakeHost.controlFor(view.execSession ?? "").setAnswerText("All delivered");
      const botControl = tmp.fakeHost.controlFor(botSession);
      botControl.sendError = new Error("bot unreachable");

      const first = await tmp.server.reconcileDelegations();
      assert.equal(first.outcomes[0]?.status, "done");
      assert.equal(first.outcomes[0]?.delivered, false);
      const pending = (await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation;
      assert.equal(pending?.status, "done");
      assert.equal(pending?.delivered, false);
      assert.equal(agentRunEpisodes(tmp).length, 1, "result + episode exist before delivery");

      botControl.sendError = null;
      tmp.server.close();
      restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      await restarted.startupRecovery;

      const after = (await restarted.checkDelegation(botSession, { execId: view.execId })).delegation;
      assert.equal(after?.status, "done");
      assert.equal(after?.delivered, true);
      assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 1, "delivered exactly once after restart");
      assert.equal(agentRunEpisodes(tmp).length, 1, "no duplicate episode on redelivery");

      await restarted.reconcileDelegations();
      assert.equal(botControl.sendCalls.filter((call) => call.requestId === `result:${view.execId}`).length, 2, "one failed + one successful attempt, never a third");
    } finally {
      restarted?.close();
      tmp.cleanup();
    }
  });

  it("cancel: stops the session, locks cancelled, reconciliation never overwrites or delivers", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "cancel me" });
      const execControl = tmp.fakeHost.controlFor(view.execSession ?? "");

      const cancelled = await tmp.server.cancelDelegation(botSession, { execId: view.execId });
      assert.equal(cancelled.status, "cancelled");
      assert.equal(execControl.stopCalls.length, 1, "SessionControl.stop called on the execution session");

      // Idempotent re-cancel: still cancelled, no second stop.
      const again = await tmp.server.cancelDelegation(botSession, { execId: view.execId });
      assert.equal(again.status, "cancelled");
      assert.equal(execControl.stopCalls.length, 1);

      // Even a late idle answer afterwards must not resurrect or deliver it.
      execControl.setAnswerText("late answer after stop");
      const sweep = await tmp.server.reconcileDelegations();
      assert.equal(sweep.scanned, 0, "cancelled rows are excluded from reconciliation");
      const after = (await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation;
      assert.equal(after?.status, "cancelled");
      assert.equal(after?.delivered, false);
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${view.execId}`).length, 0);
      assert.equal(agentRunEpisodes(tmp).length, 0);
    } finally {
      tmp.cleanup();
    }
  });

  it("cancel on a terminal delegation no-ops with its real status (no stop)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "finish me" });
      const execControl = tmp.fakeHost.controlFor(view.execSession ?? "");
      execControl.setAnswerText("done already");
      await tmp.server.reconcileDelegations();

      const refused = await tmp.server.cancelDelegation(botSession, { execId: view.execId });
      assert.equal(refused.status, "done", "terminal status is reported, not rewritten");
      assert.equal(execControl.stopCalls.length, 0);
    } finally {
      tmp.cleanup();
    }
  });

  it("failed vs stopped vs idle-no-answer are distinguished, exec session preserved, each delivered once", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const failedView = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "will fail" });
      tmp.fakeHost.controlFor(failedView.execSession ?? "").setAnswerResult({
        state: "idle",
        run: "failed",
        reason: "model_error",
        answers: [],
      });

      const stoppedView = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "will stop" });
      tmp.fakeHost.controlFor(stoppedView.execSession ?? "").setAnswerResult({
        state: "idle",
        run: "stopped",
        answers: [],
      });

      const silentView = await tmp.server.delegateToAgent(botSession, { role: "research", brief: "will go silent" });
      tmp.fakeHost.controlFor(silentView.execSession ?? "").setAnswerResult({ state: "idle", answers: [] });

      await tmp.server.reconcileDelegations();

      const failed = (await tmp.server.checkDelegation(botSession, { execId: failedView.execId })).delegation;
      assert.equal(failed?.status, "failed");
      assert.equal(failed?.execSession, failedView.execSession, "exec session link preserved for failed runs");
      assert.equal(failed?.delivered, true);

      const stopped = (await tmp.server.checkDelegation(botSession, { execId: stoppedView.execId })).delegation;
      assert.equal(stopped?.status, "stopped");
      assert.equal(stopped?.execSession, stoppedView.execSession);
      assert.equal(stopped?.delivered, true);
      assert.match(stopped?.summary ?? "", /stopped/);

      const silent = (await tmp.server.checkDelegation(botSession, { execId: silentView.execId })).delegation;
      assert.equal(silent?.status, "failed", "idle with no valid answer is failed, not done");
      assert.equal(silent?.delivered, true);

      const botControl = tmp.fakeHost.controlFor(botSession);
      for (const view of [failedView, stoppedView, silentView]) {
        assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 1);
      }
      assert.equal(agentRunEpisodes(tmp).length, 3);
      await tmp.server.reconcileDelegations();
      assert.equal(botControl.inputs.length, 3, "second sweep delivers nothing again");
    } finally {
      tmp.cleanup();
    }
  });

  it("cross-Bot isolation: Bot B cannot check or cancel Bot A's delegations", async () => {
    const tmp = createTempWorkbench();
    try {
      const planner = await setupBot(tmp, "planner");
      const reviewer = await setupBot(tmp, "reviewer");
      const mine = await tmp.server.delegateToAgent(planner.botSession, { role: "dev", brief: "planner only" });

      const seen = await tmp.server.checkDelegation(reviewer.botSession, { execId: mine.execId });
      assert.equal(seen.delegation, null, "another Bot's delegation is hidden");
      assert.deepEqual(seen.delegations, []);
      const reviewerList = await tmp.server.checkDelegation(reviewer.botSession, {});
      assert.deepEqual(reviewerList.delegations, [], "lists are scoped to the calling Bot");

      await assert.rejects(
        () => tmp.server.cancelDelegation(reviewer.botSession, { execId: mine.execId }),
        /Unknown delegation for this bot/,
      );
      const stillMine = (await tmp.server.checkDelegation(planner.botSession, { execId: mine.execId })).delegation;
      assert.equal(stillMine?.status, "running", "cross-Bot cancel changed nothing");
      assert.equal(tmp.fakeHost.controlFor(mine.execSession ?? "").stopCalls.length, 0);
    } finally {
      tmp.cleanup();
    }
  });

  it("delegation to another registered workspace binds that workspace's directory", async () => {
    const tmp = createTempWorkbench();
    const otherDir = mkdtempSync(join(tmpdir(), "pi-workbench-other-"));
    try {
      const { botSession } = await setupBot(tmp);
      tmp.server.store.registerWorkspace({ workspaceId: "ws-b", name: "B", dir: otherDir, defaultDevModel: "b-dev" });
      const view = await tmp.server.delegateToAgent(botSession, {
        workspaceId: "ws-b",
        role: "dev",
        brief: "work in B",
      });
      assert.equal(view.workspaceId, "ws-b");
      assert.deepEqual(tmp.fakeHost.makeWorkspaceCalls.at(-1), {
        name: view.execId,
        model: "b-dev",
        location: otherDir,
        shared: false,
      });
    } finally {
      tmp.cleanup();
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("worker tools delegate/check/cancel end-to-end, primary conversation only", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const conversation = new FakeConversation(botSession, [
        { role: "system", content: "You are Planner.", timestamp: 1 },
        { role: "user", content: "delegate the research", timestamp: 2 },
      ]);
      const worker = new BotWorker({
        sessionId: botSession,
        bridge: tmp.server,
        harness: new FakeHarness(conversation),
      });

      const delegated = (await callTool(worker, "delegate_to_agent", { role: "research", brief: "Research the API" }, botSession)) as DelegationView;
      assert.equal(delegated.status, "running");
      assert.ok(delegated.execId);

      const checked = (await callTool(worker, "check_delegation", { execId: delegated.execId }, botSession)) as {
        delegation: DelegationView | null;
      };
      assert.equal(checked.delegation?.execId, delegated.execId);

      tmp.fakeHost.controlFor(delegated.execSession ?? "").setAnswerText("Research findings");
      await tmp.server.reconcileDelegations();
      const after = (await callTool(worker, "check_delegation", { execId: delegated.execId }, botSession)) as {
        delegation: DelegationView | null;
      };
      assert.equal(after.delegation?.status, "done");
      assert.equal(after.delegation?.delivered, true);

      const cancelledSecond = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "second" });
      const cancelResult = (await callTool(worker, "cancel_delegation", { execId: cancelledSecond.execId }, botSession)) as DelegationView;
      assert.equal(cancelResult.status, "cancelled");

      // Non-primary conversations get no delegation tools.
      const aux = await extensionTool(worker, "delegate_to_agent").execute(
        { role: "dev", brief: "nope" },
        { conversationId: "aux-1" },
        {},
      );
      assert.equal(aux.isError, true);
    } finally {
      tmp.cleanup();
    }
  });

  it("timer reconciler sweeps, stops cleanly, and concurrent sweeps coalesce (no double delivery)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "timer work" });
      tmp.fakeHost.controlFor(view.execSession ?? "").setAnswerText("timer done");

      const [a, b] = await Promise.all([tmp.server.reconcileDelegations(), tmp.server.reconcileDelegations()]);
      assert.equal(a.scanned, 1);
      assert.equal(b.scanned, 1, "concurrent caller coalesces onto the same sweep");
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${view.execId}`).length, 1);

      const second = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "timer two" });
      tmp.fakeHost.controlFor(second.execSession ?? "").setAnswerText("timer two done");
      tmp.server.startDelegationReconciler(10);
      try {
        const deadline = Date.now() + 2_000;
        let done = false;
        while (Date.now() < deadline && !done) {
          const current = (await tmp.server.checkDelegation(botSession, { execId: second.execId })).delegation;
          done = current?.delivered === true;
          if (!done) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(done, true, "timer sweep delivered without a manual reconcile");
      } finally {
        tmp.server.stopDelegationReconciler();
      }

      const third = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "timer three" });
      tmp.fakeHost.controlFor(third.execSession ?? "").setAnswerText("timer three done");
      await new Promise((resolve) => setTimeout(resolve, 40));
      const pending = (await tmp.server.checkDelegation(botSession, { execId: third.execId })).delegation;
      assert.equal(pending?.status, "running", "stopped reconciler no longer sweeps");
      await tmp.server.reconcileDelegations();
      assert.equal(
        (await tmp.server.checkDelegation(botSession, { execId: third.execId })).delegation?.status,
        "done",
      );
    } finally {
      tmp.cleanup();
    }
  });
});
