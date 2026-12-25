import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WorkbenchBridgeContract,
  WORKBENCH_BRIDGE_METHODS,
  type WorkbenchBridge,
} from "../contract.ts";
import {
  CompactionTask,
  GenerationTask,
  HarnessPlugins,
  SessionHarness,
  WorkerRuntime,
  defineExtension,
  defineTool,
  hook,
  type HookApi,
  type Message,
  type RunEnd,
  type SetCompactionInput,
  type ToolRegistration,
} from "../host.ts";
import { BotWorker, compactionSettledCompleted, runEndAllowsStewardEvaluation } from "../worker.ts";
import { FakeConversation, FakeHarness } from "./helpers.ts";

/**
 * Structural alignment with the real Pi Roam 1.11.0 /
 * `@earendil-works/pi-durable` 1.11.0 public API (verified against the
 * published packages' `.d.ts` output): task names, hook registration
 * shapes, hook return unions, `RunEnd` kinds/reasons, and the sessions
 * contract's `setCompaction` input. No runtime dependency is added.
 */

const SESSION = "sess-contract";

function stubBridge(): WorkbenchBridge {
  const reject = async (): Promise<never> => {
    throw new Error("unused in contract test");
  };
  return {
    resolveBot: async () => ({ botId: "planner", workspaceId: "ws-a", sessionId: SESSION }),
    botSession: reject,
    renderContext: async () => ({
      botId: "planner",
      workspaceId: "ws-a",
      part: 1,
      epoch: 1,
      staticPrefix: "# Memory\n\nprefix",
      epochSnapshot: "snapshot",
      deltaTail: "",
    }),
    memoryTool: reject,
    evaluateSteward: reject,
    claimStewardOperation: reject,
    markStewardOperationExecuted: reject,
    releaseStewardOperation: reject,
    completeCompaction: reject,
    completeRollover: reject,
  };
}

const API: HookApi = { conversationId: SESSION, now: () => 0 };
const MESSAGES: Message[] = [
  { role: "system", content: "SYS", timestamp: 1 },
  { role: "user", content: "hello", timestamp: 2 },
];

describe("pi-durable contract alignment", () => {
  it("task tokens carry the real task names and hook() registers by name", () => {
    assert.equal(GenerationTask.name, "pi.generation");
    assert.equal(CompactionTask.name, "pi.compaction");
    const handlers = { beforeRequest: () => undefined };
    assert.deepEqual(hook(GenerationTask, handlers), { task: "pi.generation", handlers });
  });

  it("defineExtension and defineTool are identity functions over the structural shapes", () => {
    const tool: ToolRegistration = {
      name: "memory_search",
      description: "search",
      parameters: { type: "object", additionalProperties: true },
      execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
    };
    assert.equal(defineTool(tool), tool);
    const extension = { name: "lihui.workbench.bot-session", tools: [tool], hooks: [] };
    assert.equal(defineExtension(extension), extension);
  });

  it("registry + bridge contract tokens carry the real chord names/versions (shared by name across processes)", () => {
    assert.deepEqual(
      { kind: SessionHarness.kind, name: SessionHarness.name, version: SessionHarness.version },
      { kind: "registry", name: "pi.harness.session", version: 1 },
    );
    assert.deepEqual(
      { kind: HarnessPlugins.kind, name: HarnessPlugins.name, version: HarnessPlugins.version },
      { kind: "registry", name: "pi.harness.plugins", version: 1 },
    );
    assert.deepEqual(
      { kind: WorkerRuntime.kind, name: WorkerRuntime.name, version: WorkerRuntime.version },
      { kind: "registry", name: "pi.worker-runtime", version: 1 },
    );
    assert.equal(WorkbenchBridgeContract.kind, "remote");
    assert.equal(WorkbenchBridgeContract.name, "lihui.workbench.bridge");
    assert.equal(WorkbenchBridgeContract.version, 1);
    assert.equal(WorkbenchBridgeContract.hostAddress, "server");
    assert.deepEqual([...WORKBENCH_BRIDGE_METHODS], [
      "resolveBot",
      "botSession",
      "renderContext",
      "memoryTool",
      "evaluateSteward",
      "claimStewardOperation",
      "markStewardOperationExecuted",
      "releaseStewardOperation",
      "completeCompaction",
      "completeRollover",
    ]);
  });

  it("setCompaction input is exactly { conversation, compaction }", () => {
    const input: SetCompactionInput = { conversation: SESSION, compaction: { enabled: false } };
    assert.deepEqual(Object.keys(input).sort(), ["compaction", "conversation"]);
    assert.deepEqual(input, { conversation: SESSION, compaction: { enabled: false } });
  });

  it("worker extension registers generation + compaction hooks and the five tools", () => {
    const worker = new BotWorker({
      sessionId: SESSION,
      bridge: stubBridge(),
      harness: new FakeHarness(new FakeConversation(SESSION, MESSAGES)),
    });
    const ext = worker.extension();
    assert.equal(ext.name, "lihui.workbench.bot-session");
    assert.deepEqual(
      ext.hooks?.map((entry) => entry.task),
      ["pi.generation", "pi.compaction"],
    );
    const generation = ext.hooks?.[0]?.handlers as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(generation).sort(), ["beforeRequest", "onRunEnd"]);
    const compaction = ext.hooks?.[1]?.handlers as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(compaction), ["beforeCompact"]);
    assert.deepEqual(
      ext.tools?.map((tool) => tool.name),
      ["memory_search", "memory_read", "memory_episodes", "memory_query", "memory_bookmark"],
    );
  });

  it("beforeRequest returns { messages } (never a bare array); beforeCompact declines outside a steward compaction", async () => {
    const worker = new BotWorker({
      sessionId: SESSION,
      bridge: stubBridge(),
      harness: new FakeHarness(new FakeConversation(SESSION, MESSAGES)),
      handoffInput: () => ({ currentGoal: "目标", openItems: ["未完成"], nextStep: "下一步" }),
    });
    const ext = worker.extension();
    const gen = ext.hooks?.[0]?.handlers as {
      beforeRequest: (
        request: { messages: readonly Message[] },
        api: HookApi,
        context: object,
      ) => Promise<{ messages: readonly Message[] } | undefined>;
      onRunEnd: (end: RunEnd, api: HookApi, context: object) => void;
    };
    const result = await gen.beforeRequest({ messages: MESSAGES }, API, {});
    assert.ok(result);
    assert.ok(!Array.isArray(result), "beforeRequest result must be an object, not a bare array");
    assert.deepEqual(Object.keys(result), ["messages"]);

    const comp = ext.hooks?.[1]?.handlers as {
      beforeCompact: (
        compaction: { instructions?: string },
        api: HookApi,
        context: object,
      ) => Promise<{ kind: string; summary?: string }>;
    };
    // No steward compaction in flight on this worker: beforeCompact must
    // decline (undefined) so Durable's default compaction applies. The
    // summary-decision shape is asserted mid-flight in steward.test.ts.
    assert.equal(await comp.beforeCompact({}, API, {}), undefined);
    assert.equal(await comp.beforeCompact({ instructions: "manual大纲" }, API, {}), undefined);

    // onRunEnd is a non-blocking observer: returns void synchronously.
    assert.equal(gen.onRunEnd({ kind: "answered", taskId: "t-1" }, API, {}), undefined);
  });

  it("compaction completion requires a completed settled task (never failed/aborted)", () => {
    assert.equal(compactionSettledCompleted({ state: { status: "completed" } }), true);
    assert.equal(compactionSettledCompleted({ state: { status: "failed" } }), false);
    assert.equal(compactionSettledCompleted({ state: { status: "aborted" } }), false);
    assert.equal(compactionSettledCompleted({ state: { status: "faulted" } }), false);
    assert.equal(compactionSettledCompleted(undefined), false);
    assert.equal(
      compactionSettledCompleted({ state: { status: "terminal", outcome: { status: "completed" } } }),
      true,
      "graph-view spelling with a completed outcome also counts",
    );
    assert.equal(
      compactionSettledCompleted({ state: { status: "terminal", outcome: { status: "failed" } } }),
      false,
    );
  });

  it("RunEnd status policy: only clean answered ends allow steward evaluation", () => {
    assert.equal(runEndAllowsStewardEvaluation({ kind: "answered", taskId: "t" }), true);
    assert.equal(runEndAllowsStewardEvaluation({ kind: "answered", taskId: "t", cut: "aborted" }), false);
    assert.equal(runEndAllowsStewardEvaluation({ kind: "answered", taskId: "t", cut: "faulted" }), false);
    for (const reason of [
      "aborted",
      "reset",
      "model_error",
      "no_model",
      "faulted",
      "orphaned",
      "interrupted",
      "restart_limit",
      "nothing_to_answer",
      "turn_limit",
    ] as const) {
      assert.equal(
        runEndAllowsStewardEvaluation({ kind: "unanswered", reason, taskId: "t" }),
        false,
        `unanswered/${reason} must skip evaluation`,
      );
    }
  });
});
