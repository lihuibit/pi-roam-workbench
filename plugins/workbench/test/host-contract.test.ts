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
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  backgroundContext,
  isChordContext,
  piRoamPeer,
  resolveBridgeContext,
  type WorkbenchBridgeContractShape,
} from "../contract.ts";
import { createServerFacet } from "../server.ts";
import {
  BotSessionObject,
  BotWorker,
  compactionSettledCompleted,
  runEndAllowsStewardEvaluation,
  setupWorkerFacet,
} from "../worker.ts";
import workerFacet from "../worker.ts";
import {
  createTempWorkbench,
  FakeConversation,
  FakeFacetHost,
  FakeHarness,
  openSeedMemory,
  writeBotFile,
} from "./helpers.ts";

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
    delegateToAgent: reject,
    checkDelegation: reject,
    cancelDelegation: reject,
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
    if (piRoamPeer === null) {
      // Standalone fallback declaration: hostAddress must be a function
      // (chord requires (params) => Address, e.g. () => Server()).
      assert.equal(typeof WorkbenchBridgeContract.hostAddress, "function");
    } else {
      // Real chord declaration: the runtime object is {kind,name,version,
      // fingerprint}; the hostAddress/methods declaration lives in chord's
      // WeakMap and is verified via contractData in the peer test below.
      assert.equal(typeof (WorkbenchBridgeContract as { fingerprint?: unknown }).fingerprint, "string");
    }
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
      "delegateToAgent",
      "checkDelegation",
      "cancelDelegation",
    ]);
  });

  it("setCompaction input is exactly { conversation, compaction }", () => {
    const input: SetCompactionInput = { conversation: SESSION, compaction: { enabled: false } };
    assert.deepEqual(Object.keys(input).sort(), ["compaction", "conversation"]);
    assert.deepEqual(input, { conversation: SESSION, compaction: { enabled: false } });
  });

  it("worker extension registers generation + compaction hooks and the five memory + three delegation tools", () => {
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
      [
        "memory_search",
        "memory_read",
        "memory_episodes",
        "memory_query",
        "memory_bookmark",
        "delegate_to_agent",
        "check_delegation",
        "cancel_delegation",
      ],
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

describe("declared contracts (real chord declaration, fallback when peer absent)", () => {
  it("bridge contract declares a function hostAddress and all 13 remote methods", () => {
    if (piRoamPeer === null) {
      // Fallback declaration carries the shape locally: function
      // hostAddress + all 13 methods declared.
      assert.equal(typeof WorkbenchBridgeContract.hostAddress, "function");
      assert.ok(WorkbenchBridgeContract.methods, "fallback declaration must declare methods locally");
      assert.deepEqual(
        Object.keys(WorkbenchBridgeContract.methods).sort(),
        [...WORKBENCH_BRIDGE_METHODS].sort(),
      );
      const address = WorkbenchBridgeContract.hostAddress({ session: SESSION }) as { kind?: unknown };
      assert.equal(address.kind, "server");
    } else {
      // Real declaration: chord's runtime object hides hostAddress/methods
      // in its WeakMap; contractData acceptance (peer test below) proves
      // the declaration — made with hostAddress: () => Server() and all
      // 10 methods — was registered.
      assert.equal(typeof (WorkbenchBridgeContract as { fingerprint?: unknown }).fingerprint, "string");
    }
  });

  it("FakeFacetHost rejects hand-built contract literals but accepts our declared contracts", () => {
    const host = new FakeFacetHost();
    const handBuilt = {
      kind: "remote",
      name: "lihui.workbench.bridge",
      version: 1,
      params: { session: "sessionId" },
      hostAddress: () => ({ kind: "server", params: {}, key: "server" }),
      methods: {},
    };
    assert.throws(
      () => host.serve(handBuilt, () => ({})),
      /not a declared contract/,
    );
    if (piRoamPeer === null) {
      // Fallback declarations are tracked in a local WeakSet by identity,
      // so spread copies are refused by the fake as well. (With the real
      // peer, chord's own WeakMap refuses spreads — contractData test.)
      assert.throws(
        () => host.serve({ ...WorkbenchBridgeContract }, () => ({})),
        /not a declared contract/,
        "spread copies of a declared contract are refused too",
      );
    }
    // Declared fallback (marked) or real peer contract (fingerprinted): accepted.
    host.serve(WorkbenchBridgeContract, () => ({}));
    host.serve(BotSessionObject, () => ({}));
    assert.equal(host.served.has(WorkbenchBridgeContract), true);
    assert.equal(host.served.has(BotSessionObject), true);
  });

  it("server and worker facets serve the declared contracts through FakeFacetHost", () => {
    const serverHost = new FakeFacetHost();
    const serverFacet = createServerFacet(() => stubBridge());
    (serverFacet as { setup: (host: unknown, self: unknown) => void }).setup(serverHost, {});
    assert.equal(serverHost.served.has(WorkbenchBridgeContract), true);

    const workerHost = new FakeFacetHost();
    (workerFacet as unknown as { setup: (host: unknown, self: unknown) => void }).setup(workerHost, {});
    assert.equal(workerHost.served.has(BotSessionObject), true);
  });
});

/** Locate real chord's facet/contract modules next to the installed peer, if any. */
function locateRealChord(): { facetUrl: string; contractUrl: string; indexUrl: string } | null {
  try {
    // pi-roam's ./v1 export is ESM-only, so resolve via import.meta.resolve
    // (CJS require.resolve fails with ERR_PACKAGE_PATH_NOT_EXPORTED).
    const specifier = "@earendil-works/pi-roam/v1";
    const resolved = import.meta.resolve(specifier);
    const piRoamEntry = realpathSync(fileURLToPath(resolved));
    // The v1 entry sits deep in the package (dist/src/api/v1/index.js);
    // walk up ancestors looking for a sibling chord install.
    const candidates: string[] = [];
    let dir = dirname(piRoamEntry);
    for (let depth = 0; depth < 8; depth++) {
      candidates.push(join(dir, "chord"));
      candidates.push(join(dir, "@earendil-works", "chord"));
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    for (const chordRoot of candidates) {
      const facetPath = join(chordRoot, "dist", "host", "facet.js");
      const contractPath = join(chordRoot, "dist", "contracts", "contract.js");
      const indexPath = join(chordRoot, "dist", "index.js");
      if (existsSync(facetPath) && existsSync(contractPath) && existsSync(indexPath)) {
        return {
          facetUrl: pathToFileURL(facetPath).href,
          contractUrl: pathToFileURL(contractPath).href,
          indexUrl: pathToFileURL(indexPath).href,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

const realChord = locateRealChord();

describe("real chord setUp/contractData verification (peer installed)", () => {
  it(
    "our contracts and default facets pass real chord 1.11.0 setUp and contractData",
    { skip: realChord === null || piRoamPeer === null },
    async () => {
      const { setUp } = (await import(realChord!.facetUrl)) as {
        setUp: (name: string, facet: unknown, host: unknown) => { served: Array<{ contract?: unknown }> };
      };
      const { contractData } = (await import(realChord!.contractUrl)) as {
        contractData: (contract: unknown) => { name: string; versions: unknown[] };
      };

      // contractData refuses hand-built/spread copies in an internal WeakMap.
      assert.equal(contractData(WorkbenchBridgeContract).name, "lihui.workbench.bridge");
      assert.equal(
        (contractData(BotSessionObject) as { name: string }).name,
        "lihui.workbench.bot-session-object",
      );
      assert.throws(
        () => contractData({ ...WorkbenchBridgeContractShapeCarrier() }),
        /not a declared contract/,
      );

      const stubHost = { references: () => ({ value: [] }), principalKey: () => "test-principal" };
      const serverFacet = createServerFacet(() => stubBridge());
      const serverUp = setUp("lihui.workbench.server", serverFacet, stubHost);
      assert.equal(serverUp.served.length >= 1, true);
      for (const entry of serverUp.served) {
        if (entry.contract) contractData(entry.contract);
      }

      const workerUp = setUp("lihui.workbench.worker", workerFacet, stubHost);
      assert.equal(workerUp.served.length >= 1, true);
      for (const entry of workerUp.served) {
        if (entry.contract) contractData(entry.contract);
      }
    },
  );

  it(
    "bridge context resolution uses the peer BACKGROUND_CONTEXT, never bare {}",
    { skip: realChord === null || piRoamPeer === null },
    () => {
    assert.ok(piRoamPeer);
    const peerBackground = (piRoamPeer as { BACKGROUND_CONTEXT?: unknown }).BACKGROUND_CONTEXT;
    assert.equal(isChordContext(peerBackground), true);
    assert.equal(backgroundContext, peerBackground);
    assert.equal(resolveBridgeContext({}), peerBackground);
    assert.equal(resolveBridgeContext(peerBackground), peerBackground);
    assert.equal(isChordContext({}), false);
    assert.equal(isChordContext(undefined), false);
  });

  it(
    "two real chord hosts linked: beforeRequest, memory_search and onRunEnd rollover cross the link",
    { skip: realChord === null || piRoamPeer === null, timeout: 30_000 },
    async () => {
      const chord = (await import(realChord!.indexUrl)) as {
        createHost(options: Record<string, unknown>): {
          load(facets: unknown[], context: unknown): Promise<{ failed: Array<{ plugin: string; error?: { message?: string } }> }>;
          get(type: unknown, params: unknown, context: unknown): Promise<unknown>;
          registry(token: unknown, context: unknown): Promise<{ value: unknown }>;
          accept(link: unknown, options: unknown, context: unknown): void;
          connect(link: unknown, options: unknown, context: unknown): void;
          close(): Promise<void>;
        };
        memoryLinkPair(): [unknown, unknown];
        defineFacet(setup: (host: { serve(type: unknown, impl: unknown): void }, self: unknown) => void): {
          setup: (host: never, self: never) => void;
        };
      };
      const peer = piRoamPeer as unknown as {
        Server(): unknown;
        BACKGROUND_CONTEXT: object;
      };
      const BG = peer.BACKGROUND_CONTEXT;
      assert.equal(backgroundContext, BG);

      interface CapturedExtension {
        hooks?: Array<{ task: string; handlers: Record<string, unknown> }>;
        tools?: Array<{
          name: string;
          execute(
            args: Record<string, unknown>,
            api: object,
            context: object,
          ): Promise<{ isError?: boolean; structuredOutput?: unknown }>;
        }>;
      }

      const tmp = createTempWorkbench();
      const hostErrors: string[] = [];
      const onError = (error: { error?: { message?: string }; message?: string }): void => {
        hostErrors.push(error.error?.message ?? error.message ?? "host error");
      };
      let hostA: Awaited<ReturnType<typeof chord.createHost>> | undefined;
      let hostB: Awaited<ReturnType<typeof chord.createHost>> | undefined;
      try {
        tmp.server.store.registerBot({ botId: "planner", name: "planner", workspaceId: "ws-a" });
        const bot = await tmp.server.ensureBotSession("planner");
        assert.ok(bot.sessionId);
        const sessionId = bot.sessionId;
        writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 方案没经我确认之前，不要派 Agent 去改代码。\n");
        const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
        const event = seed.append({ actor: "user", kind: "message", content: "先看方案对比：端口镜像验收口径" });
        seed.createEpisode({
          kind: "chat_segment",
          title: "方案讨论",
          summary: "比较两种端口镜像方案",
          startEventId: event.id,
          endEventId: event.id,
        });
        seed.rewriteCognition(`# 认知\n\n- 用户倾向先看方案对比 [#e${event.id}]\n`);
        seed.close();

        const transcript: Message[] = [
          { role: "system", content: "You are Planner.", timestamp: 1 },
          { role: "user", content: "继续做端口镜像方案", timestamp: 2 },
        ];
        const conversation = new FakeConversation(sessionId, transcript);
        const harness = new FakeHarness(conversation);

        // Host A (server): the real server facet serving the bridge contract.
        hostA = chord.createHost({
          address: peer.Server(),
          principal: { kind: "host-a" },
          onError,
          readyTimeout: 5000,
        });
        const serverLoad = await hostA.load(
          [{ name: "lihui.workbench.server", facet: createServerFacet(() => tmp.server) }],
          BG,
        );
        assert.deepEqual(serverLoad.failed, []);

        // Host B (worker/session): capture facet (registry providers) + worker facet.
        let captured: CapturedExtension[] = [];
        const captureFacet = chord.defineFacet((host) => {
          host.serve(HarnessPlugins, {
            compose: (table: Array<{ value: unknown }>) => {
              captured = table.flatMap((entry) =>
                Array.isArray(entry.value) ? (entry.value as CapturedExtension[]) : [entry.value as CapturedExtension],
              );
              return captured;
            },
          });
          host.serve(WorkerRuntime, { compose: () => ({ session: sessionId }) });
        });
        const workerRealFacet = chord.defineFacet((host, _self) => {
          setupWorkerFacet(host as never, {
            harness,
            sessionId,
            primaryConversationId: sessionId,
          });
        });
        hostB = chord.createHost({ principal: { kind: "host-b" }, onError, readyTimeout: 5000 });
        const [linkA, linkB] = chord.memoryLinkPair();
        hostA.accept(linkA, { principal: { kind: "host-b" }, trusted: true }, BG);
        hostB.connect(linkB, { principal: { kind: "host-a" }, trusted: true }, BG);
        const workerLoad = await hostB.load(
          [
            { name: "lihui.workbench.capture", facet: captureFacet },
            { name: "lihui.workbench.worker", facet: workerRealFacet },
          ],
          BG,
        );
        assert.deepEqual(workerLoad.failed, []);

        // Hold the bot-session object live (as a real host does), then read
        // the composed HarnessPlugins registry value to obtain the extension.
        await hostB.get(BotSessionObject, {}, BG);
        const registryValue = await hostB.registry(HarnessPlugins, BG);
        assert.equal(Array.isArray(registryValue.value), true);
        assert.equal(captured.length, 1, "worker facet must contribute exactly one extension");
        const extension = captured[0];
        assert.ok(extension);
        const generation = extension.hooks?.find((entry) => entry.task === "pi.generation");
        assert.ok(generation);
        const handlers = generation.handlers as {
          beforeRequest: (
            request: { messages: readonly Message[] },
            api: object,
            context: object,
          ) => Promise<{ messages: readonly Message[] } | undefined>;
          onRunEnd: (end: object, api: object, context: object) => void;
        };
        const api = { conversationId: sessionId, now: () => 0 };

        // beforeRequest memory injection across the link.
        const injected = await handlers.beforeRequest({ messages: conversation.active }, api, BG);
        assert.ok(injected, "beforeRequest must succeed across the link (not fall back to undefined)");
        const joined = injected.messages
          .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
          .join("\n");
        assert.match(joined, /<memory-snapshot/);
        assert.match(joined, /不要派 Agent/);

        // memory_search across the link.
        const search = extension.tools?.find((tool) => tool.name === "memory_search");
        assert.ok(search);
        const toolResult = await search.execute({ query: "端口镜像" }, api, BG);
        assert.equal(toolResult.isError, undefined, "memory_search must not throw across the link");
        assert.ok(Array.isArray(toolResult.structuredOutput), "memory_search must return results across the link");
        assert.ok((toolResult.structuredOutput as unknown[]).length >= 1);

        // onRunEnd rollover across the link: reset + completeRollover.
        tmp.server.requestBotRollover("planner", "manual");
        handlers.onRunEnd({ kind: "answered", taskId: "e2e-run-1" }, api, BG);
        const deadline = Date.now() + 10_000;
        while (conversation.resetCalls.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(conversation.resetCalls.length, 1, "onRunEnd must trigger conversation.reset across the link");
        const after = await tmp.server.botSession(sessionId);
        assert.equal(after.part, 2, "completeRollover must land across the link");
        assert.equal(after.pending_rollover, null);
        assert.deepEqual(hostErrors, []);
      } finally {
        await hostB?.close().catch(() => undefined);
        await hostA?.close().catch(() => undefined);
        tmp.cleanup();
      }
    },
  );

  it(
    "two real chord hosts linked: delegate_to_agent, check_delegation and cancel_delegation cross the link",
    { skip: realChord === null || piRoamPeer === null, timeout: 30_000 },
    async () => {
      const chord = (await import(realChord!.indexUrl)) as {
        createHost(options: Record<string, unknown>): {
          load(facets: unknown[], context: unknown): Promise<{ failed: Array<{ plugin: string }> }>;
          get(type: unknown, params: unknown, context: unknown): Promise<unknown>;
          registry(token: unknown, context: unknown): Promise<{ value: unknown }>;
          accept(link: unknown, options: unknown, context: unknown): void;
          connect(link: unknown, options: unknown, context: unknown): void;
          close(): Promise<void>;
        };
        memoryLinkPair(): [unknown, unknown];
        defineFacet(setup: (host: { serve(type: unknown, impl: unknown): void }, self: unknown) => void): {
          setup: (host: never, self: never) => void;
        };
      };
      const peer = piRoamPeer as unknown as { Server(): unknown; BACKGROUND_CONTEXT: object };
      const BG = peer.BACKGROUND_CONTEXT;

      interface CapturedExtension {
        tools?: Array<{
          name: string;
          execute(
            args: Record<string, unknown>,
            api: object,
            context: object,
          ): Promise<{ isError?: boolean; structuredOutput?: unknown }>;
        }>;
      }
      interface DelegationToolView {
        status: string;
        execId: string;
        execSession: string | null;
        delivered: boolean;
        resultAnchor: string | null;
      }

      const tmp = createTempWorkbench();
      const hostErrors: string[] = [];
      const onError = (error: { error?: { message?: string }; message?: string }): void => {
        hostErrors.push(error.error?.message ?? error.message ?? "host error");
      };
      let hostA: Awaited<ReturnType<typeof chord.createHost>> | undefined;
      let hostB: Awaited<ReturnType<typeof chord.createHost>> | undefined;
      try {
        tmp.server.store.registerBot({ botId: "planner", name: "planner", workspaceId: "ws-a" });
        const bot = await tmp.server.ensureBotSession("planner");
        assert.ok(bot.sessionId);
        const sessionId = bot.sessionId;
        const conversation = new FakeConversation(sessionId, [
          { role: "system", content: "You are Planner.", timestamp: 1 },
          { role: "user", content: "delegate the fix", timestamp: 2 },
        ]);
        const harness = new FakeHarness(conversation);

        hostA = chord.createHost({ address: peer.Server(), principal: { kind: "host-a" }, onError, readyTimeout: 5000 });
        const serverLoad = await hostA.load(
          [{ name: "lihui.workbench.server", facet: createServerFacet(() => tmp.server) }],
          BG,
        );
        assert.deepEqual(serverLoad.failed, []);

        let captured: CapturedExtension[] = [];
        const captureFacet = chord.defineFacet((host) => {
          host.serve(HarnessPlugins, {
            compose: (table: Array<{ value: unknown }>) => {
              captured = table.flatMap((entry) =>
                Array.isArray(entry.value) ? (entry.value as CapturedExtension[]) : [entry.value as CapturedExtension],
              );
              return captured;
            },
          });
          host.serve(WorkerRuntime, { compose: () => ({ session: sessionId }) });
        });
        const workerRealFacet = chord.defineFacet((host, _self) => {
          setupWorkerFacet(host as never, { harness, sessionId, primaryConversationId: sessionId });
        });
        hostB = chord.createHost({ principal: { kind: "host-b" }, onError, readyTimeout: 5000 });
        const [linkA, linkB] = chord.memoryLinkPair();
        hostA.accept(linkA, { principal: { kind: "host-b" }, trusted: true }, BG);
        hostB.connect(linkB, { principal: { kind: "host-a" }, trusted: true }, BG);
        const workerLoad = await hostB.load(
          [
            { name: "lihui.workbench.capture", facet: captureFacet },
            { name: "lihui.workbench.worker", facet: workerRealFacet },
          ],
          BG,
        );
        assert.deepEqual(workerLoad.failed, []);
        await hostB.get(BotSessionObject, {}, BG);
        const registryValue = await hostB.registry(HarnessPlugins, BG);
        assert.equal(Array.isArray(registryValue.value), true);
        assert.equal(captured.length, 1, "worker facet must contribute exactly one extension");
        const extension = captured[0];
        assert.ok(extension);
        const api = { conversationId: sessionId, now: () => 0 };
        const toolOf = (name: string) => {
          const tool = extension.tools?.find((candidate) => candidate.name === name);
          assert.ok(tool, `tool ${name} must be registered across the link`);
          return tool;
        };

        // delegate_to_agent across the link: durable row, exec session, dispatched brief.
        const delegatedResult = await toolOf("delegate_to_agent").execute(
          { role: "dev", brief: "Fix the counter across the link" },
          api,
          BG,
        );
        assert.equal(delegatedResult.isError, undefined, "delegate_to_agent must not throw across the link");
        const delegated = delegatedResult.structuredOutput as DelegationToolView;
        assert.equal(delegated.status, "running");
        assert.ok(delegated.execSession);
        assert.equal(tmp.fakeHost.controlFor(delegated.execSession).inputsWithRequestId(delegated.execId).length, 1);

        // Finish + deliver on the server, then check_delegation across the link.
        tmp.fakeHost.controlFor(delegated.execSession).setAnswerText("Fixed across the link");
        await tmp.server.reconcileDelegations();
        const checkedResult = await toolOf("check_delegation").execute({ execId: delegated.execId }, api, BG);
        assert.equal(checkedResult.isError, undefined, "check_delegation must not throw across the link");
        const checked = checkedResult.structuredOutput as { delegation: DelegationToolView | null };
        assert.equal(checked.delegation?.status, "done");
        assert.equal(checked.delegation?.delivered, true);
        assert.match(checked.delegation?.resultAnchor ?? "", /^\[#e\d+\]$/);

        // cancel_delegation across the link: locks cancelled and stops the exec session.
        const secondResult = await toolOf("delegate_to_agent").execute(
          { role: "research", brief: "Second brief to cancel" },
          api,
          BG,
        );
        const second = secondResult.structuredOutput as DelegationToolView;
        assert.equal(second.status, "running");
        const cancelledResult = await toolOf("cancel_delegation").execute({ execId: second.execId }, api, BG);
        assert.equal(cancelledResult.isError, undefined, "cancel_delegation must not throw across the link");
        const cancelled = cancelledResult.structuredOutput as DelegationToolView;
        assert.equal(cancelled.status, "cancelled");
        assert.equal(tmp.fakeHost.controlFor(second.execSession ?? "").stopCalls.length, 1);

        assert.deepEqual(hostErrors, []);
      } finally {
        await hostB?.close().catch(() => undefined);
        await hostA?.close().catch(() => undefined);
        tmp.cleanup();
      }
    },
  );
});

function WorkbenchBridgeContractShapeCarrier(): Record<string, unknown> {
  const shape: WorkbenchBridgeContractShape = WorkbenchBridgeContract;
  return { ...shape };
}
