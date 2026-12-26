import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { DelegationView } from "../contract.ts";
import type { SessionHost } from "../host.ts";
import { createPiRoamSessionHost, piRoamSessionsPeer } from "../piroam-host.ts";
import { WorkbenchServer, delegationAnswerMatches } from "../server.ts";
import { BotWorker } from "../worker.ts";
import {
  FakeConversation,
  FakeHarness,
  FakeSessionControl,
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
    // PR #18 §5: delegation requires a resolvable model; default to a
    // main model unless a test explicitly opts out with null.
    ...(opts.mainModel !== undefined ? { mainModel: opts.mainModel } : { mainModel: "acme/main" }),
  });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  // PR #19 §4.1: the reconciler defers completion notices while the Bot
  // session reads `working`; these flows expect an idle Bot.
  tmp.fakeHost.controlFor(bot.sessionId).setAnswerResult({ state: "idle", answers: [] });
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
      tmp.server.store.updateWorkspace("ws-a", { defaultDevModel: "acme/dev", defaultReviewModel: "acme/review" });
      const { botSession } = await setupBot(tmp, "planner", { mainModel: "acme/main" });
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
        name: `workbench-exec-${view.execId}`,
        model: "acme/dev",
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
      assert.match(deliveries[0]?.text ?? "", new RegExp(`Sub-agent ${view.execId} dev done`));
      assert.match(deliveries[0]?.text ?? "", /model acme\/dev/);
      assert.match(deliveries[0]?.text ?? "", /\[#e\d+\]/);
      assert.match(deliveries[0]?.text ?? "", /Exec session: sess-2/);
      assert.doesNotMatch(deliveries[0]?.text ?? "", /Done: counter fixed, tests pass/, "no raw result excerpt in the notice");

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
      const { botSession } = await setupBot(tmp, "planner", { mainModel: "acme/main" });
      // No workspace defaults: dev and research fall back to the Bot main model.
      const dev = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "dev work" });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "acme/main");
      const explicit = await tmp.server.delegateToAgent(botSession, {
        role: "dev",
        brief: "explicit work",
        model: "acme/chosen",
      });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "acme/chosen");

      tmp.server.store.updateWorkspace("ws-a", { defaultReviewModel: "acme/review" });
      const review = await tmp.server.delegateToAgent(botSession, { role: "review", brief: "review work" });
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.at(-1)?.model, "acme/review");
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
      // PR #19 §4.1: LIST mode must not mark delivered (only an
      // execId-scoped check or a memory_read of the result event does).
      const pending = (await tmp.server.checkDelegation(botSession, {})).delegations.find(
        (entry) => entry.execId === view.execId,
      );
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
    // Grace 0: the idle-no-answer row fails immediately (legacy classification).
    const tmp = createTempWorkbench({ delegationStartupGraceMs: 0 });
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
      tmp.server.store.registerWorkspace({ workspaceId: "ws-b", name: "B", dir: otherDir, defaultDevModel: "acme/b-dev" });
      const view = await tmp.server.delegateToAgent(botSession, {
        workspaceId: "ws-b",
        role: "dev",
        brief: "work in B",
      });
      assert.equal(view.workspaceId, "ws-b");
      assert.deepEqual(tmp.fakeHost.makeWorkspaceCalls.at(-1), {
        name: `workbench-exec-${view.execId}`,
        model: "acme/b-dev",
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

  it("MF3: a creating row dispatched on the recovery sweep is not classified failed on that same sweep", async () => {
    const tmp = createTempWorkbench();
    let restarted: WorkbenchServer | undefined;
    try {
      const { botSession } = await setupBot(tmp);
      tmp.fakeHost.makeWorkspaceError = new Error("host down");
      const stuck = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "recover idle" });
      assert.equal(stuck.status, "creating");
      tmp.fakeHost.makeWorkspaceError = null;

      tmp.server.close();
      // On recovery the exec session exists but has not started (idle, no answer).
      const scriptingHost: SessionHost = {
        ...tmp.fakeHost.host,
        makeWorkspace: async (input) => {
          const made = await tmp.fakeHost.host.makeWorkspace(input);
          tmp.fakeHost.controlFor(made.sessionId).setAnswerResult({ state: "idle", answers: [] });
          return made;
        },
      };
      restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: scriptingHost });
      await restarted.startupRecovery;

      const afterSweep = (await restarted.checkDelegation(botSession, { execId: stuck.execId })).delegation;
      assert.equal(afterSweep?.status, "running", "just-dispatched row stays running, not failed");
      assert.equal(afterSweep?.delivered, false);
      assert.equal(
        tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${stuck.execId}`).length,
        0,
        "nothing delivered on the dispatching sweep",
      );

      tmp.fakeHost.controlFor(afterSweep?.execSession ?? "").setAnswerText("recovered answer");
      await restarted.reconcileDelegations();
      const done = (await restarted.checkDelegation(botSession, { execId: stuck.execId })).delegation;
      assert.equal(done?.status, "done");
      assert.equal(done?.delivered, true);
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${stuck.execId}`).length, 1);
    } finally {
      restarted?.close();
      tmp.cleanup();
    }
  });

  it("MF4: delegate and a concurrent sweep coalesce onto exactly one makeWorkspace per exec", async () => {
    const tmp = createTempWorkbench();
    let server: WorkbenchServer | undefined;
    try {
      const { botSession } = await setupBot(tmp);
      tmp.server.close();
      let releaseMake!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseMake = resolve;
      });
      let enteredMake!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredMake = resolve;
      });
      let execMakes = 0;
      const gatedHost: SessionHost = {
        ...tmp.fakeHost.host,
        makeWorkspace: async (input) => {
          if (input.name.startsWith("workbench-exec-")) {
            execMakes += 1;
            enteredMake();
            await gate;
          }
          return tmp.fakeHost.host.makeWorkspace(input);
        },
      };
      server = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: gatedHost });
      await server.startupRecovery;

      const pDelegate = server.delegateToAgent(botSession, { role: "dev", brief: "race me" });
      await entered;
      const pSweep = server.reconcileDelegations();
      releaseMake();
      const [view, sweep] = await Promise.all([pDelegate, pSweep]);

      assert.equal(execMakes, 1, "exactly one makeWorkspace attempt for the exec");
      assert.equal(
        tmp.fakeHost.makeWorkspaceCalls.filter((call) => call.name === `workbench-exec-${view.execId}`).length,
        1,
      );
      assert.equal(view.status, "running");
      assert.equal(sweep.outcomes.find((outcome) => outcome.execId === view.execId)?.action, "dispatched");
      assert.equal(tmp.fakeHost.controlFor(view.execSession ?? "").inputsWithRequestId(view.execId).length, 1);
    } finally {
      server?.close();
      tmp.cleanup();
    }
  });

  it("MF5: crash after make-before-persist reuses the deterministic-name session on recovery", async () => {
    const tmp = createTempWorkbench();
    let restarted: WorkbenchServer | undefined;
    try {
      const { botSession } = await setupBot(tmp);
      const execControl = tmp.fakeHost.controlFor("sess-2");
      execControl.sendError = new Error("send down");
      const stuck = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "lost persist" });
      assert.equal(stuck.execSession, "sess-2");
      const makesBefore = tmp.fakeHost.makeWorkspaceCalls.length;
      execControl.sendError = null;

      tmp.server.close();
      // Simulate the crash window: makeWorkspace succeeded, but the
      // exec_session binding never committed to SQLite.
      const db = new DatabaseSync(join(tmp.dataDir, "events.sqlite"));
      try {
        db.prepare("UPDATE delegations SET exec_session = NULL WHERE exec_id = ?").run(stuck.execId);
      } finally {
        db.close();
      }

      restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      await restarted.startupRecovery;

      const recovered = (await restarted.checkDelegation(botSession, { execId: stuck.execId })).delegation;
      assert.equal(recovered?.execSession, "sess-2", "existing session found by deterministic name");
      assert.equal(recovered?.status, "running");
      assert.equal(tmp.fakeHost.makeWorkspaceCalls.length, makesBefore, "no duplicate orphan session created");
      assert.equal(execControl.inputsWithRequestId(stuck.execId).length, 1);
    } finally {
      restarted?.close();
      tmp.cleanup();
    }
  });

  it("Nice-2: cancel during in-flight makeWorkspace stops the new session and never sends the brief", async () => {
    const tmp = createTempWorkbench();
    let server: WorkbenchServer | undefined;
    try {
      const { botSession } = await setupBot(tmp);
      tmp.server.close();
      let releaseMake!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseMake = resolve;
      });
      let enteredMake!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredMake = resolve;
      });
      const gatedHost: SessionHost = {
        ...tmp.fakeHost.host,
        makeWorkspace: async (input) => {
          if (input.name.startsWith("workbench-exec-")) {
            enteredMake();
            await gate;
          }
          return tmp.fakeHost.host.makeWorkspace(input);
        },
      };
      server = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: gatedHost });
      await server.startupRecovery;

      const pDelegate = server.delegateToAgent(botSession, { role: "dev", brief: "cancel mid-make" });
      await entered;
      const listed = await server.checkDelegation(botSession, {});
      const execId = listed.delegations[0]?.execId ?? "";
      assert.ok(execId.length > 0);
      const cancelled = await server.cancelDelegation(botSession, { execId });
      assert.equal(cancelled.status, "cancelled");
      assert.equal(cancelled.execSession, null);

      releaseMake();
      const view = await pDelegate;
      assert.equal(view.status, "cancelled");
      const createdId = tmp.fakeHost.sessionsByName.get(`workbench-exec-${execId}`);
      assert.ok(createdId, "the session was created after the cancel landed");
      const execControl = tmp.fakeHost.controlFor(createdId);
      assert.equal(execControl.stopCalls.length, 1, "new session stopped immediately once make resolved");
      assert.equal(execControl.sendCalls.length, 0, "brief never sent");
      assert.equal(execControl.inputs.length, 0);

      await server.reconcileDelegations();
      assert.equal((await server.checkDelegation(botSession, { execId })).delegation?.status, "cancelled");
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${execId}`).length, 0);
    } finally {
      server?.close();
      tmp.cleanup();
    }
  });

  it("Nice-1: delegationAnswerMatches requires a fresh timestamp and some proof of origin", () => {
    const plugin = { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" } as const;
    const delegation = { created_at: 1000 };
    assert.equal(delegationAnswerMatches({ text: "x", at: 1000, author: plugin }, delegation), true);
    assert.equal(
      delegationAnswerMatches({ text: "x", at: 999, author: plugin }, delegation),
      false,
      "a stale plugin answer predating the delegation never matches",
    );
    assert.equal(delegationAnswerMatches({ text: "x", at: 1001, author: null }, delegation), true);
    assert.equal(
      delegationAnswerMatches({ text: "x", at: 0, author: null }, delegation),
      false,
      "neither author nor timestamp proves nothing",
    );
    assert.equal(
      delegationAnswerMatches(
        { text: "x", at: 1001, author: { kind: "plugin", plugin: "someone.else", name: "Other" } },
        delegation,
      ),
      false,
    );
    assert.equal(delegationAnswerMatches({ text: "   ", at: 1001, author: plugin }, delegation), false);
  });

  it("MF2: constructor interval auto-reconciles on the timer without manual sweeps, close stops it", async () => {
    const tmp = createTempWorkbench({ delegationReconcileIntervalMs: 10 });
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "auto timer" });
      tmp.fakeHost.controlFor(view.execSession ?? "").setAnswerText("auto done");
      const deadline = Date.now() + 2_000;
      let delivered = false;
      while (Date.now() < deadline && !delivered) {
        delivered =
          (await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation?.delivered === true;
        if (!delivered) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(delivered, true, "timer sweep finished and delivered with no manual reconcileDelegations()");
      assert.equal((await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation?.status, "done");
    } finally {
      tmp.server.close();
      assert.equal(
        (tmp.server as unknown as { delegationTimer: unknown }).delegationTimer,
        null,
        "close() stops the reconciler timer",
      );
      tmp.cleanup();
    }
  });

  it("MF1 adapter: createPiRoamSessionHost maps make/control/find onto peer-shaped providers", async () => {
    const controls = new Map<string, FakeSessionControl>();
    const controlFor = (sessionId: string): FakeSessionControl => {
      let control = controls.get(sessionId);
      if (!control) {
        control = new FakeSessionControl(sessionId);
        controls.set(sessionId, control);
      }
      return control;
    };
    const madeArgs: Array<Record<string, unknown>> = [];
    const sessions = new Map<string, string>();
    const things = {
      pi: async () => "pi-ws",
      makeWorkspace: async (args: Record<string, unknown>) => {
        madeArgs.push(args);
        const id = `made-${madeArgs.length}`;
        sessions.set(String(args.name), id);
        return { workspace: id };
      },
    };
    const root = {
      get: async (contract: { name: string }, params: Record<string, string>) => {
        if (contract.name === "pi.sessions.control") {
          const control = controlFor(params.session ?? "");
          return {
            send: (args: never) => control.send(args),
            answer: (args: never) => control.answer(args),
            stop: (args: never) => control.stop(args),
          };
        }
        if (contract.name === "pi.things.workspace") {
          return {
            children: {
              watch: async () => ({
                value: {
                  rows: [...sessions].map(([name, workspace]) => ({
                    workspace,
                    name,
                    kind: "pi.sessions.session",
                  })),
                },
                stop: () => undefined,
              }),
            },
          };
        }
        throw new Error(`unexpected contract ${contract.name}`);
      },
    };
    const host = createPiRoamSessionHost({
      things: things as never,
      runtime: { host: { root: async (fn: (root: unknown) => Promise<unknown>) => fn(root) } },
      sessionControlContract: { name: "pi.sessions.control" },
      sessionWorkspaceKind: { name: "pi.sessions.session" },
      workspaceContract: { name: "pi.things.workspace" },
      context: () => ({}),
      machineId: "machine-1",
    });

    const made = await host.makeWorkspace({
      name: "workbench-exec-exec-1",
      model: "acme/dev-1",
      location: "/proj",
      shared: false,
    });
    assert.equal(made.sessionId, "made-1");
    assert.deepEqual(madeArgs[0], {
      kind: "pi.sessions.session",
      workspace: "pi-ws",
      name: "workbench-exec-exec-1",
      input: {
        model: { provider: "acme", model: "dev-1", thinking: "medium" },
        location: { kind: "folder", location: { machine: "machine-1", folder: "/proj" } },
        shared: false,
      },
      by: { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" },
    });
    assert.equal(await host.findSessionByName?.("workbench-exec-exec-1"), "made-1");
    assert.equal(await host.findSessionByName?.("nope"), undefined);

    const control = host.sessionControl?.("made-1");
    assert.ok(control);
    await control.send({
      text: "brief",
      author: { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" },
      requestId: "r1",
      whenBusy: "followUp",
    });
    controlFor("made-1").setAnswerText("the answer");
    const answer = await control.answer({ entries: 10 });
    assert.equal(answer.state, "idle");
    assert.equal(answer.answers[0]?.text, "the answer");
    await control.stop();
    assert.equal(controlFor("made-1").stopCalls.length, 1);
    assert.equal(
      host.primaryConversationKey?.("made-1"),
      typeof piRoamSessionsPeer?.ROOT_MAIN === "string" ? piRoamSessionsPeer.ROOT_MAIN : undefined,
    );

    // No machine resolvable (the fake root has no OneThing/ThisDevice):
    // folder binding fails loudly instead of silently passing location: null.
    const unbound = createPiRoamSessionHost({
      things: things as never,
      runtime: { host: { root: async (fn: (root: unknown) => Promise<unknown>) => fn(root) } },
      sessionControlContract: { name: "pi.sessions.control" },
      sessionWorkspaceKind: { name: "pi.sessions.session" },
      workspaceContract: { name: "pi.things.workspace" },
      context: () => ({}),
    });
    await assert.rejects(
      () => unbound.makeWorkspace({ name: "unbound", model: null, location: "/proj", shared: false }),
      /no local machine id resolvable/,
    );
    assert.equal(madeArgs.length, 1, "the unbound make never reached makeWorkspace");
  });

  it("placedLocationFn receives the root Ctx (with .get), never a bare chord Context (PR-6 QA fix)", async () => {
    // Real `placedLocation` calls `ctx.get(MachineKeeper, {})`: passing a
    // plain chord Context made it throw on `.get` and silently skip path
    // normalization (raw folder bound). The adapter must now hand the
    // helper the runtime root scope's Ctx.
    const madeArgs: Array<Record<string, unknown>> = [];
    const things = {
      pi: async () => "pi-ws",
      makeWorkspace: async (args: Record<string, unknown>) => {
        madeArgs.push(args);
        return { workspace: `made-${madeArgs.length}` };
      },
    };
    const root = {
      get: async () => {
        throw new Error("unexpected get");
      },
    };
    const placedCalls: Array<{ parent: string; folder: string; ctx: unknown }> = [];
    // Mimics the real helper: requires a Ctx with .get, normalizes the folder spelling.
    const placedLocationFn = async (
      parent: string,
      location: { machine: string; folder: string },
      ctx: unknown,
    ) => {
      placedCalls.push({ parent, folder: location.folder, ctx });
      const get = (ctx as { get?: unknown } | null)?.get;
      if (typeof get !== "function") throw new TypeError("ctx.get is not a function");
      return { machine: location.machine, folder: location.folder.replace(/\/+$/, "") + "/" };
    };
    const host = createPiRoamSessionHost({
      things: things as never,
      runtime: { host: { root: async (fn: (root: unknown) => Promise<unknown>) => fn(root) } },
      sessionControlContract: { name: "pi.sessions.control" },
      sessionWorkspaceKind: { name: "pi.sessions.session" },
      workspaceContract: { name: "pi.things.workspace" },
      context: () => ({}),
      machineId: "machine-1",
      placedLocationFn,
    });

    const made = await host.makeWorkspace({ name: "placed-ok", model: null, location: "/proj", shared: false });
    assert.equal(made.sessionId, "made-1");
    assert.equal(placedCalls.length, 1, "placedLocationFn ran (no catch fallback)");
    assert.equal(placedCalls[0]?.parent, "pi-ws");
    assert.equal(typeof (placedCalls[0]?.ctx as { get?: unknown })?.get, "function");
    const location = (madeArgs[0]?.["input"] as { location?: { location?: { folder?: string } } })?.location?.location;
    assert.equal(location?.folder, "/proj/", "normalized folder spelling applied");

    // A placement refusal still falls back to binding the raw folder.
    const refusing = createPiRoamSessionHost({
      things: things as never,
      runtime: { host: { root: async (fn: (root: unknown) => Promise<unknown>) => fn(root) } },
      sessionControlContract: { name: "pi.sessions.control" },
      sessionWorkspaceKind: { name: "pi.sessions.session" },
      workspaceContract: { name: "pi.things.workspace" },
      context: () => ({}),
      machineId: "machine-1",
      placedLocationFn: async () => {
        throw new Error("folder missing on machine");
      },
    });
    const fallback = await refusing.makeWorkspace({ name: "placed-fallback", model: null, location: "/proj", shared: false });
    assert.equal(fallback.sessionId, "made-2");
    const fallbackLocation = (madeArgs[1]?.["input"] as { location?: { location?: { folder?: string } } })?.location
      ?.location;
    assert.equal(fallbackLocation?.folder, "/proj", "refused placement binds the raw folder");
  });

  it("MF-B1: idle sweeps inside startup grace stay running; a later answer completes + delivers once", async () => {
    const tmp = createTempWorkbench({ delegationStartupGraceMs: 60_000 });
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "slow starter" });
      const execControl = tmp.fakeHost.controlFor(view.execSession ?? "");
      execControl.setAnswerResult({ state: "idle", answers: [] });

      for (let sweep = 0; sweep < 3; sweep += 1) {
        await tmp.server.reconcileDelegations();
        const current = (await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation;
        assert.equal(current?.status, "running", `sweep ${sweep + 1}: unstarted idle session must not fail yet`);
        assert.equal(current?.delivered, false);
      }
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${view.execId}`).length, 0);

      execControl.setAnswerText("started late, finished clean");
      await tmp.server.reconcileDelegations();
      const done = (await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation;
      assert.equal(done?.status, "done");
      assert.equal(done?.delivered, true);
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${view.execId}`).length, 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("MF-B2: observed working then idle-no-answer fails immediately (no grace wait)", async () => {
    const tmp = createTempWorkbench({ delegationStartupGraceMs: 60_000 });
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "dies mid-run" });
      const execControl = tmp.fakeHost.controlFor(view.execSession ?? "");

      // Fake default answer state is `working`: the sweep observes it.
      await tmp.server.reconcileDelegations();
      assert.equal((await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation?.status, "running");

      execControl.setAnswerResult({ state: "idle", answers: [] });
      await tmp.server.reconcileDelegations();
      const failed = (await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation;
      assert.equal(failed?.status, "failed", "seen-working + idle-no-answer fails at once, grace notwithstanding");
      assert.equal(failed?.delivered, true);
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${view.execId}`).length, 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("MF-B3: idle-no-answer past delegationStartupGraceMs fails as never-started", async () => {
    const tmp = createTempWorkbench({ delegationStartupGraceMs: 30 });
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "never starts" });
      const execControl = tmp.fakeHost.controlFor(view.execSession ?? "");
      execControl.setAnswerResult({ state: "idle", answers: [] });

      await new Promise((resolve) => setTimeout(resolve, 60));
      await tmp.server.reconcileDelegations();
      const failed = (await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation;
      assert.equal(failed?.status, "failed", "startup grace elapsed with no working observation and no answer");
      assert.match(failed?.summary ?? "", /never started|idle without/);
      assert.equal(failed?.delivered, true);
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${view.execId}`).length, 1);
    } finally {
      tmp.cleanup();
    }
  });
});
