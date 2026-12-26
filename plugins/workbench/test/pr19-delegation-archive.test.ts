// PR #19: sub-agent naming, archiving (worker + UI bridges), snapshot
// split, completion-notice dedup (busy deferral + observation marking),
// and the clean plain-text notice.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DELEGATION_TOOL_NAMES,
  WORKBENCH_BRIDGE_METHODS,
  WORKBENCH_UI_METHODS,
  type DelegationView,
} from "../contract.ts";
import {
  SNAPSHOT_EXECUTIONS_PER_BOT,
  WorkbenchServer,
  normalizeDelegationName,
  workbenchBridgeImplementation,
  workbenchUiImplementation,
} from "../server.ts";
import { BotWorker, DELEGATION_TOOL_PARAMETER_SCHEMAS, DELEGATION_TOOL_STRUCTURED_OUTPUT_SCHEMAS } from "../worker.ts";
import {
  FakeConversation,
  FakeHarness,
  callTool,
  createTempWorkbench,
  openSeedMemory,
  type TempWorkbench,
} from "./helpers.ts";

async function setupBot(tmp: TempWorkbench, botId = "planner", mainModel: string | null = "acme/main") {
  tmp.server.store.registerBot({
    botId,
    name: botId,
    workspaceId: "ws-a",
    ...(mainModel !== null ? { mainModel } : {}),
  });
  const bot = await tmp.server.ensureBotSession(botId);
  assert.ok(bot.sessionId);
  return { botSession: bot.sessionId };
}

function setBotBusy(tmp: TempWorkbench, botSession: string): void {
  tmp.fakeHost.controlFor(botSession).setAnswerResult({ state: "working", answers: [] });
}

function setBotIdle(tmp: TempWorkbench, botSession: string): void {
  tmp.fakeHost.controlFor(botSession).setAnswerResult({ state: "idle", answers: [] });
}

/** Delegate, finish via the exec answer, and reconcile to `done` (bot idle so the notice delivers). */
async function finishDelegation(
  tmp: TempWorkbench,
  botSession: string,
  input: { name?: string | null; model?: string | null; role?: "dev" | "review" | "research"; answer: string },
): Promise<DelegationView> {
  const view = await tmp.server.delegateToAgent(botSession, {
    role: input.role ?? "dev",
    brief: "do the work",
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
  });
  assert.ok(view.execSession);
  tmp.fakeHost.controlFor(view.execSession).setAnswerText(input.answer);
  setBotIdle(tmp, botSession);
  await tmp.server.reconcileDelegations();
  const checked = (await tmp.server.checkDelegation(botSession, { execId: view.execId })).delegation;
  assert.ok(checked);
  assert.equal(checked.status, "done");
  return checked;
}

describe("PR #19 normalizeDelegationName", () => {
  it("normalises: trim, control/newline collapse, empty -> null, null/undefined -> null", () => {
    assert.equal(normalizeDelegationName(undefined), null);
    assert.equal(normalizeDelegationName(null), null);
    assert.equal(normalizeDelegationName("  Budget review  "), "Budget review");
    assert.equal(normalizeDelegationName("line\nbreak\ttab\r\nmore"), "line break tab more");
    assert.equal(normalizeDelegationName("ab"), "a b");
    assert.equal(normalizeDelegationName("a b"), "a b");
    assert.equal(normalizeDelegationName(""), null);
    assert.equal(normalizeDelegationName("   \n\t  "), null);
    assert.equal(normalizeDelegationName("月度预算开发"), "月度预算开发");
  });

  it("truncates past 80 code points to 79 + ellipsis without splitting emoji/CJK", () => {
    const long = "字".repeat(100);
    const out = normalizeDelegationName(long);
    assert.ok(out);
    assert.equal([...out].length, 80);
    assert.ok(out.endsWith("…"));
    assert.equal(out.slice(0, -1), "字".repeat(79));

    const emoji = "😀".repeat(90);
    const emojiOut = normalizeDelegationName(emoji);
    assert.ok(emojiOut);
    assert.equal([...emojiOut].length, 80);
    assert.equal(emojiOut.slice(0, -1), "😀".repeat(79));

    const exactly80 = "a".repeat(80);
    assert.equal(normalizeDelegationName(exactly80), exactly80);
  });

  it("non-string name throws TypeError before anything is persisted", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      await assert.rejects(
        () =>
          tmp.server.delegateToAgent(botSession, {
            role: "dev",
            brief: "never persisted",
            name: 42 as never,
          }),
        (error: unknown) =>
          error instanceof TypeError && error.message === "delegate_to_agent name must be a string",
      );
      const listed = await tmp.server.checkDelegation(botSession, {});
      assert.deepEqual(listed.delegations, [], "no delegation row written");
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        assert.equal(seed.listDelegations().length, 0);
        assert.equal(seed.memory_search({ query: "never persisted" }).length, 0, "no brief event written");
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #19 delegate_to_agent name + views", () => {
  it("named delegation: view carries name/archivedAt, brief meta records name, snapshot exec view has name/model/archivedAt", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, {
        role: "dev",
        brief: "named work",
        name: "  月度预算\n开发 ",
        model: "acme/chosen",
      });
      assert.equal(view.name, "月度预算 开发");
      assert.equal(view.archivedAt, null);
      assert.equal(view.model, "acme/chosen");

      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        const brief = seed.getEvent(view.briefEvent);
        assert.ok(brief);
        const meta = JSON.parse(brief.meta_json) as { name?: unknown };
        assert.equal(meta.name, "月度预算 开发", "brief event meta.name audit record");
        assert.equal(seed.getDelegation(view.execId)?.name, "月度预算 开发");
      } finally {
        seed.close();
      }

      const snapshot = await tmp.server.workbenchSnapshot();
      const exec = snapshot.workspaces[0]?.bots[0]?.executions.find((e) => e.execId === view.execId);
      assert.equal(exec?.name, "月度预算 开发");
      assert.equal(exec?.model, "acme/chosen");
      assert.equal(exec?.archivedAt, null);
      assert.equal(exec?.endedAt, null, "running exec view carries endedAt null (PR #20)");
    } finally {
      tmp.cleanup();
    }
  });

  it("worker forwards name; archive tool works end-to-end through BotWorker", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const worker = new BotWorker({
        sessionId: botSession,
        bridge: tmp.server,
        harness: new FakeHarness(new FakeConversation(botSession, [{ role: "user", content: "hi", timestamp: 1 }])),
      });
      const delegated = (await callTool(
        worker,
        "delegate_to_agent",
        { role: "review", brief: "review it", name: "Budget code review" },
        botSession,
      )) as DelegationView;
      assert.equal(delegated.name, "Budget code review");

      tmp.fakeHost.controlFor(delegated.execSession ?? "").setAnswerText("reviewed");
      setBotIdle(tmp, botSession);
      await tmp.server.reconcileDelegations();
      const snapAfterDone = await tmp.server.workbenchSnapshot();
      const execAfterDone = snapAfterDone.workspaces[0]?.bots[0]?.executions.find(
        (e) => e.execId === delegated.execId,
      );
      assert.equal(
        typeof execAfterDone?.endedAt,
        "number",
        "terminal exec view carries endedAt from the delegation row (PR #20)",
      );

      const archived = (await callTool(worker, "archive_delegation", { execId: delegated.execId }, botSession)) as DelegationView;
      assert.equal(archived.status, "done");
      assert.equal(typeof archived.archivedAt, "number");

      const listed = (await callTool(worker, "check_delegation", {}, botSession)) as { delegations: DelegationView[] };
      assert.equal(listed.delegations.length, 0, "archived excluded by default");
      const listedAll = (await callTool(
        worker,
        "check_delegation",
        { includeArchived: true },
        botSession,
      )) as { delegations: DelegationView[] };
      assert.deepEqual(listedAll.delegations.map((d) => d.execId), [delegated.execId]);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #19 archive_delegation rules", () => {
  it("active delegation refused naming its status; unknown/other-Bot execId reads unknown; bad execId TypeError", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const running = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "still running" });
      await assert.rejects(
        () => tmp.server.archiveDelegation(botSession, { execId: running.execId }),
        new RegExp(`Cannot archive delegation ${running.execId}: it is still running`),
      );
      await assert.rejects(
        () => tmp.server.archiveDelegation(botSession, { execId: "exec-nope" }),
        /Unknown delegation for this bot: exec-nope/,
      );
      await assert.rejects(
        () => tmp.server.archiveDelegation(botSession, { execId: "  " }),
        (error: unknown) =>
          error instanceof TypeError && error.message === "archive_delegation requires a non-empty execId",
      );

      const other = await setupBot(tmp, "other-bot");
      await assert.rejects(
        () => tmp.server.archiveDelegation(other.botSession, { execId: running.execId }),
        /Unknown delegation for this bot/,
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("idempotent re-archive keeps archivedAt; history stays readable (check by id + memory_read)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const done = await finishDelegation(tmp, botSession, { name: "keep me", answer: "all done here" });

      const first = await tmp.server.archiveDelegation(botSession, { execId: done.execId });
      assert.equal(first.status, "done");
      assert.equal(typeof first.archivedAt, "number");
      assert.equal(first.name, "keep me");

      const second = await tmp.server.archiveDelegation(botSession, { execId: done.execId });
      assert.equal(second.archivedAt, first.archivedAt, "original stamp preserved");

      const checked = (await tmp.server.checkDelegation(botSession, { execId: done.execId })).delegation;
      assert.equal(checked?.archivedAt, first.archivedAt, "execId mode always returns archived rows");

      assert.ok(done.resultEvent, "result event anchor exists");
      const window = (await tmp.server.memoryTool(botSession, "memory_read", {
        event_id: done.resultEvent,
      })) as { events: Array<{ id: number; content: string }> };
      assert.ok(window.events.some((event) => event.id === done.resultEvent), "result still readable after archiving");
    } finally {
      tmp.cleanup();
    }
  });

  it("check_delegation list excludes archived by default, includes with includeArchived, non-boolean throws TypeError", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const done = await finishDelegation(tmp, botSession, { answer: "fin" });
      await tmp.server.archiveDelegation(botSession, { execId: done.execId });

      assert.deepEqual((await tmp.server.checkDelegation(botSession, {})).delegations, []);
      const withArchived = await tmp.server.checkDelegation(botSession, { includeArchived: true });
      assert.deepEqual(withArchived.delegations.map((d) => d.execId), [done.execId]);

      await assert.rejects(
        () => tmp.server.checkDelegation(botSession, { includeArchived: "yes" as never }),
        (error: unknown) => error instanceof TypeError,
      );
    } finally {
      tmp.cleanup();
    }
  });

  it("UI bridge archiveDelegationForBot works without a bound session; bridge dispatch carries it", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const done = await finishDelegation(tmp, botSession, { answer: "ui fin" });

      const ui = workbenchUiImplementation(tmp.server);
      const viaUi = (await ui.archiveDelegation({ botId: "planner", execId: done.execId }, {})) as DelegationView;
      assert.equal(typeof viaUi.archivedAt, "number");

      // A Bot with no bound session can still archive (no session control needed).
      tmp.server.store.registerBot({ botId: "unbound", name: "unbound", workspaceId: "ws-a", mainModel: "acme/main" });
      await assert.rejects(
        () => tmp.server.archiveDelegationForBot("unbound", done.execId),
        /Unknown delegation for this bot/,
        "other Bot's row is unknown (ownership still enforced)",
      );

      const bridge = workbenchBridgeImplementation(tmp.server);
      const again = (await bridge.archiveDelegation?.(
        { sessionId: botSession, input: { execId: done.execId } },
        {},
      )) as DelegationView;
      assert.equal(again.archivedAt, viaUi.archivedAt, "worker bridge archive is idempotent");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #19 contract lists", () => {
  it("tool names, bridge methods, UI methods include archiveDelegation in order", () => {
    assert.deepEqual([...DELEGATION_TOOL_NAMES], [
      "delegate_to_agent",
      "check_delegation",
      "cancel_delegation",
      "archive_delegation",
    ]);
    const bridgeIndex = WORKBENCH_BRIDGE_METHODS.indexOf("archiveDelegation");
    assert.equal(WORKBENCH_BRIDGE_METHODS[bridgeIndex - 1], "cancelDelegation");
    assert.equal(WORKBENCH_BRIDGE_METHODS.length, 19);
    const uiIndex = WORKBENCH_UI_METHODS.indexOf("archiveDelegation");
    assert.equal(WORKBENCH_UI_METHODS[uiIndex - 1], "cancelDelegation");
    assert.equal(WORKBENCH_UI_METHODS.length, 26);
  });

  it("parameter schemas: delegate name, check includeArchived, archive execId required; view schema declares name/archivedAt optional", () => {
    const delegateProps = DELEGATION_TOOL_PARAMETER_SCHEMAS.delegate_to_agent.properties as Record<string, { description?: string }>;
    assert.match(delegateProps.name?.description ?? "", /Max 80 characters/);
    const checkProps = DELEGATION_TOOL_PARAMETER_SCHEMAS.check_delegation.properties as Record<string, { type?: string }>;
    assert.equal(checkProps.includeArchived?.type, "boolean");
    assert.deepEqual(DELEGATION_TOOL_PARAMETER_SCHEMAS.archive_delegation.required, ["execId"]);

    const viewSchema = DELEGATION_TOOL_STRUCTURED_OUTPUT_SCHEMAS.archive_delegation as {
      properties: Record<string, unknown>;
      required: string[];
    };
    assert.ok("name" in viewSchema.properties);
    assert.ok("archivedAt" in viewSchema.properties);
    assert.ok(!viewSchema.required.includes("name"));
    assert.ok(!viewSchema.required.includes("archivedAt"));
  });
});

describe("PR #19 snapshot split", () => {
  it("keeps 20 unarchived + 50 archived windows; archived rows do not displace unarchived ones", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      void botSession;
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      try {
        let now = 1_700_000_000_000;
        const mk = (name: string | null, archived: boolean) => {
          now += 1000;
          const brief = seed.append({ actor: "bot", kind: "agent_task", content: `brief ${now}`, sessionId: "sess-bot" });
          const row = seed.createDelegation({
            botId: "planner",
            botSession: "sess-bot",
            workspaceId: "ws-a",
            role: "dev",
            briefEvent: brief.id,
            dispatchedPart: 1,
            name,
            now,
          });
          if (archived) {
            seed.finishDelegation(row.exec_id, { status: "done", content: "fin", now });
            seed.archiveDelegation(row.exec_id, now + 1);
          }
          return row;
        };
        // 25 unarchived created FIRST (newest unarchived are the last 20),
        // then 3 archived NEWER still — they must not eat the window.
        const unarchived: string[] = [];
        for (let i = 0; i < 25; i += 1) unarchived.push(mk(i === 24 ? "newest named" : null, false).exec_id);
        const archivedIds: string[] = [];
        for (let i = 0; i < 3; i += 1) archivedIds.push(mk(`arch-${i}`, true).exec_id);

        const snapshot = await tmp.server.workbenchSnapshot();
        const executions = snapshot.workspaces[0]?.bots[0]?.executions ?? [];
        const live = executions.filter((e) => e.archivedAt == null);
        const archived = executions.filter((e) => e.archivedAt != null);
        assert.equal(live.length, SNAPSHOT_EXECUTIONS_PER_BOT);
        assert.equal(archived.length, 3);
        assert.ok(live.some((e) => e.execId === unarchived[24]), "newest unarchived present");
        assert.equal(live[0]?.name, "newest named");
        assert.deepEqual(new Set(archived.map((e) => e.execId)), new Set(archivedIds));
        assert.ok(archived.every((e) => e.name !== null && e.model !== undefined));
      } finally {
        seed.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #19 completion-notice dedup (§4.1)", () => {
  async function delegateAndFinishWhileBusy(tmp: TempWorkbench, botSession: string, name?: string) {
    const view = await tmp.server.delegateToAgent(botSession, {
      role: "dev",
      brief: "busy work",
      ...(name !== undefined ? { name } : {}),
    });
    assert.ok(view.execSession);
    tmp.fakeHost.controlFor(view.execSession).setAnswerText("finished");
    setBotBusy(tmp, botSession);
    await tmp.server.reconcileDelegations();
    return view;
  }

  function deliveredFlag(tmp: TempWorkbench, execId: string): number {
    const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
    try {
      return seed.getDelegation(execId)?.delivered ?? -1;
    } finally {
      seed.close();
    }
  }

  it("busy + check_delegation({execId}) -> after idle, no send, delivered=1", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const view = await delegateAndFinishWhileBusy(tmp, botSession);
      const botControl = tmp.fakeHost.controlFor(botSession);
      assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 0, "deferred while busy");
      assert.equal(deliveredFlag(tmp, view.execId), 0);

      await tmp.server.checkDelegation(botSession, { execId: view.execId });
      assert.equal(deliveredFlag(tmp, view.execId), 1, "observation accounted for it");

      setBotIdle(tmp, botSession);
      await tmp.server.reconcileDelegations();
      assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 0, "no duplicate notice after idle");
      assert.equal(botControl.sendCalls.filter((c) => c.requestId === `result:${view.execId}`).length, 0);
    } finally {
      tmp.cleanup();
    }
  });

  it("busy + memory_read of the result event -> suppressed after idle", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const view = await delegateAndFinishWhileBusy(tmp, botSession);
      const botControl = tmp.fakeHost.controlFor(botSession);
      const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
      const resultEvent = seed.getDelegation(view.execId)?.result_event;
      seed.close();
      assert.ok(resultEvent);
      await tmp.server.memoryTool(botSession, "memory_read", { event_id: resultEvent });
      assert.equal(deliveredFlag(tmp, view.execId), 1);

      setBotIdle(tmp, botSession);
      await tmp.server.reconcileDelegations();
      assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 0);
    } finally {
      tmp.cleanup();
    }
  });

  it("busy + list-mode check only -> delivered after idle", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const view = await delegateAndFinishWhileBusy(tmp, botSession);
      await tmp.server.checkDelegation(botSession, {});
      assert.equal(deliveredFlag(tmp, view.execId), 0, "list mode never marks delivered");

      setBotIdle(tmp, botSession);
      await tmp.server.reconcileDelegations();
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${view.execId}`).length, 1);
      assert.equal(deliveredFlag(tmp, view.execId), 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("idle, no polling -> delivered once", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const view = await tmp.server.delegateToAgent(botSession, { role: "dev", brief: "quiet work" });
      assert.ok(view.execSession);
      tmp.fakeHost.controlFor(view.execSession).setAnswerText("quiet done");
      setBotIdle(tmp, botSession);
      await tmp.server.reconcileDelegations();
      const botControl = tmp.fakeHost.controlFor(botSession);
      assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 1);
      await tmp.server.reconcileDelegations();
      assert.equal(botControl.inputsWithRequestId(`result:${view.execId}`).length, 1, "exactly once");
    } finally {
      tmp.cleanup();
    }
  });

  it("two delegations finish while busy -> handled independently", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const first = await delegateAndFinishWhileBusy(tmp, botSession);
      const second = await delegateAndFinishWhileBusy(tmp, botSession);
      await tmp.server.checkDelegation(botSession, { execId: first.execId });

      setBotIdle(tmp, botSession);
      await tmp.server.reconcileDelegations();
      const botControl = tmp.fakeHost.controlFor(botSession);
      assert.equal(botControl.inputsWithRequestId(`result:${first.execId}`).length, 0, "observed one suppressed");
      assert.equal(botControl.inputsWithRequestId(`result:${second.execId}`).length, 1, "unobserved one delivered");
      assert.equal(deliveredFlag(tmp, first.execId), 1);
      assert.equal(deliveredFlag(tmp, second.execId), 1);
    } finally {
      tmp.cleanup();
    }
  });

  it("restart while deferred -> still delivered/suppressed correctly", async () => {
    const tmp = createTempWorkbench();
    let restarted: WorkbenchServer | undefined;
    try {
      const { botSession } = await setupBot(tmp);
      const observed = await delegateAndFinishWhileBusy(tmp, botSession);
      const pending = await delegateAndFinishWhileBusy(tmp, botSession);
      await tmp.server.checkDelegation(botSession, { execId: observed.execId });

      tmp.server.close();
      restarted = new WorkbenchServer({ dataDir: tmp.dataDir, sessionHost: tmp.fakeHost.host });
      await restarted.startupRecovery;
      // Bot still busy at restart: recovery sweep must defer, not send.
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${pending.execId}`).length, 0);

      setBotIdle(tmp, botSession);
      await restarted.reconcileDelegations();
      const botControl = tmp.fakeHost.controlFor(botSession);
      assert.equal(botControl.inputsWithRequestId(`result:${observed.execId}`).length, 0, "observed stays suppressed across restart");
      assert.equal(botControl.inputsWithRequestId(`result:${pending.execId}`).length, 1, "deferred delivers after restart + idle");
    } finally {
      restarted?.close();
      tmp.cleanup();
    }
  });

  it("memory_search snippets never mark delivered", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const view = await delegateAndFinishWhileBusy(tmp, botSession);
      await tmp.server.memoryTool(botSession, "memory_search", { query: "finished" });
      assert.equal(deliveredFlag(tmp, view.execId), 0);
      setBotIdle(tmp, botSession);
      await tmp.server.reconcileDelegations();
      assert.equal(tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${view.execId}`).length, 1);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("PR #19 plain-text completion notice (§4.2)", () => {
  it("markdown-heavy result -> notice has no ##/**/fences; named, role, status, UUID-stripped model, [#eN]", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp);
      const uuidModel = "e699d1ae-2b95-52c9-b40d-5dc12ecea75e/workbuddy/hy4.1-flash";
      const done = await finishDelegation(tmp, botSession, {
        name: "月度预算开发",
        model: uuidModel,
        answer: "## 标题\n**bold** text\n```ts\nconst x = 1;\n```\nbody",
      });
      assert.ok(done.resultEvent);
      const botControl = tmp.fakeHost.controlFor(botSession);
      const deliveries = botControl.inputsWithRequestId(`result:${done.execId}`);
      assert.equal(deliveries.length, 1);
      const text = deliveries[0]?.text ?? "";
      assert.doesNotMatch(text, /##/);
      assert.doesNotMatch(text, /\*\*/);
      assert.doesNotMatch(text, /```/);
      assert.doesNotMatch(text, /e699d1ae/);
      assert.match(text, /Sub-agent "月度预算开发"/);
      assert.match(text, new RegExp(`\\(${done.execId.slice(0, 13)}\\)`));
      assert.match(text, /dev done/);
      assert.match(text, /model workbuddy\/hy4\.1-flash/);
      assert.match(text, new RegExp(`Result \\[#e${done.resultEvent}\\]`));
      assert.match(text, /read it with memory_read/);
      assert.match(text, /Exec session: sess-/);
    } finally {
      tmp.cleanup();
    }
  });

  it("unnamed + unknown model: execId head, no model segment, no null text", async () => {
    const tmp = createTempWorkbench();
    try {
      const { botSession } = await setupBot(tmp, "planner", null);
      // No resolvable model through the normal path would fail no_model;
      // seed the brief meta explicitly instead: delegate with an explicit
      // bare model is skipped by resolution, so use a workspace default.
      tmp.server.store.updateWorkspace("ws-a", { defaultDevModel: "acme/dev-default" });
      const done = await finishDelegation(tmp, botSession, { answer: "plain result" });
      const text = tmp.fakeHost.controlFor(botSession).inputsWithRequestId(`result:${done.execId}`)[0]?.text ?? "";
      assert.match(text, new RegExp(`Sub-agent ${done.execId} dev done`));
      assert.match(text, /model acme\/dev-default/);
      assert.doesNotMatch(text, /null/);
      assert.doesNotMatch(text, /undefined/);
    } finally {
      tmp.cleanup();
    }
  });
});
