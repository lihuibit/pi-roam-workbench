import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WorkbenchBridgeContract,
  WorkbenchUiContract,
  WORKBENCH_BRIDGE_METHODS,
  WORKBENCH_UI_METHODS,
  type WorkbenchBridge,
} from "../contract.ts";
import { registerWorkbenchWeb } from "../ui.ts";
import {
  CodingRailSectionsToken,
  SessionPartsToken,
  TranslationsToken,
  registerPageHold,
  registerWebCommand,
  webMessageTitle,
  workbenchTranslations,
} from "../web-host.ts";
import {
  CompactionTask,
  GenerationTask,
  ToolTask,
  defineFacet,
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
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  backgroundContext,
  isChordContext,
  piRoamPeer,
  resolveBridgeContext,
  type WorkbenchBridgeContractShape,
} from "../contract.ts";
import {
  ServerRuntimeToken,
  piRoamEnvironmentsPeer,
  piRoamServerPeer,
  piRoamSessionsPeer,
} from "../piroam-host.ts";
import serverFacetDefault, {
  buildProductionWorkbenchServer,
  createDefaultServerFacet,
  createServerFacet,
  isReleasedHandleError,
  sessionHostForPartSelf,
} from "../server.ts";
import { WorkbenchStore } from "../store.ts";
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
  FakeSessionControl,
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
      conventionsBlock: "## Conventions\n\n- rule\n",
      hasConventions: true,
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
    archiveDelegation: reject,
    updateBotProfile: reject,
    captureEvents: reject,
    reportContextUsage: reject,
    checkToolProhibition: reject,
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
    assert.equal(ToolTask.name, "pi.tool");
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
      "archiveDelegation",
      "updateBotProfile",
      "captureEvents",
      "reportContextUsage",
      "checkToolProhibition",
      "recordPartStartEntry",
    ]);
  });

  it("setCompaction input is exactly { conversation, compaction }", () => {
    const input: SetCompactionInput = { conversation: SESSION, compaction: { enabled: false } };
    assert.deepEqual(Object.keys(input).sort(), ["compaction", "conversation"]);
    assert.deepEqual(input, { conversation: SESSION, compaction: { enabled: false } });
  });

  it("worker extension registers generation + compaction + tool hooks, the identity section, and the five memory + four delegation + one profile tools", () => {
    const worker = new BotWorker({
      sessionId: SESSION,
      bridge: stubBridge(),
      harness: new FakeHarness(new FakeConversation(SESSION, MESSAGES)),
    });
    const ext = worker.extension();
    assert.equal(ext.name, "lihui.workbench.bot-session");
    assert.deepEqual(
      ext.hooks?.map((entry) => entry.task),
      ["pi.generation", "pi.compaction", "pi.tool"],
    );
    const generation = ext.hooks?.[0]?.handlers as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(generation).sort(), ["beforeRequest", "onRunEnd"]);
    const compaction = ext.hooks?.[1]?.handlers as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(compaction), ["beforeCompact"]);
    const toolHooks = ext.hooks?.[2]?.handlers as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(toolHooks), ["beforeTool"]);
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
        "archive_delegation",
        "update_bot_profile",
      ],
    );
    assert.deepEqual(
      ext.sections?.map((section) => section.key),
      ["workbench-identity"],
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
  it("bridge contract declares a function hostAddress and all 19 remote methods", () => {
    if (piRoamPeer === null) {
      // Fallback declaration carries the shape locally: function
      // hostAddress + all 19 methods declared.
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
      // 15 methods — was registered.
      assert.equal(typeof (WorkbenchBridgeContract as { fingerprint?: unknown }).fingerprint, "string");
    }
  });

  it("every returning method declares a non-void return schema (QA Round 4 P1)", () => {
    // In Chord, single-argument method(input) declares a VOID
    // method: cross-process calls then return null/undefined (or
    // worse) instead of the impl's value. Every bridge/UI method
    // returns a value, so every declaration must pass the 2nd
    // return-schema argument. Lock it at the declaration site.
    const contractSource = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "contract.ts"),
      "utf8",
    );
    assert.ok(
      !/\.method\(args\(\)\)/.test(contractSource),
      "no single-argument (void) method() declarations remain in contract.ts",
    );
    const declared = [...contractSource.matchAll(/\.method\(args\(\), piRoamPeer\.unknown\(\)\)/g)];
    assert.equal(declared.length, WORKBENCH_BRIDGE_METHODS.length + WORKBENCH_UI_METHODS.length);
    if (piRoamPeer === null) {
      // Standalone fallback declarations carry the same non-void result.
      for (const entry of [
        ...Object.values(WorkbenchBridgeContract.methods),
        ...Object.values(WorkbenchUiContract.methods),
      ]) {
        assert.equal((entry as { result?: unknown }).result, "unknown");
      }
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
      assert.equal(contractData(WorkbenchUiContract).name, "lihui.workbench.ui");
      assert.throws(
        () => contractData({ ...(WorkbenchUiContract as object) }),
        /not a declared contract/,
      );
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

      // The DEFAULT production server facet (`export default`) passes too.
      const defaultUp = setUp("lihui.workbench.server.default", serverFacetDefault, stubHost);
      assert.equal(defaultUp.served.length >= 1, true);
      for (const entry of defaultUp.served) {
        if (entry.contract) contractData(entry.contract);
      }
    },
  );

  it(
    "web registration passes real chord setUp with the real CodingRailSections/SessionParts tokens (PR-6)",
    { skip: realChord === null || piRoamPeer === null, timeout: 30_000 },
    async () => {
      const { setUp } = (await import(realChord!.facetUrl)) as {
        setUp: (name: string, facet: unknown, host: unknown) => { served: Array<{ contract?: unknown }> };
      };
      // The same registration `web.tsx` performs (Node cannot import
      // `.tsx`; plugin check covers the file itself). Real tokens +
      // real `command()`/`pageHold()` registrars must pass setUp.
      const webFacet = defineFacet((_host, self) => {
        registerWorkbenchWeb(self, {
          Translations: TranslationsToken,
          translations: workbenchTranslations,
          CodingRailSections: CodingRailSectionsToken,
          SessionParts: SessionPartsToken,
          commandFn: registerWebCommand,
          pageHoldFn: registerPageHold,
          titleFor: webMessageTitle,
          railSectionComponent: () => null,
          botHeaderComponent: () => null,
          commandHoldComponent: () => null,
        });
      });
      const stubHost = { references: () => ({ value: [] }), principalKey: () => "test-principal" };
      const up = setUp("lihui.workbench.web", webFacet as never, stubHost);
      assert.ok(up !== null && typeof up === "object", "web facet setUp accepted the registration");
      const contributions = (up as { contributions?: Array<{ registry: { name: string }; value: unknown }> }).contributions;
      if (contributions !== undefined) {
        const translations = contributions.find((entry) => entry.registry.name === "chord.translations");
        assert.ok(translations, "Translations contributed under real setUp");
        assert.equal(translations.value, workbenchTranslations, "the singleton catalog payload");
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
    "two real chord hosts linked: delegate_to_agent, check_delegation, cancel_delegation and archive_delegation cross the link",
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
        name: string | null;
        archivedAt: number | null;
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
        tmp.server.store.registerBot({
          botId: "planner",
          name: "planner",
          workspaceId: "ws-a",
          mainModel: "acme/dev-1",
        });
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
          { role: "dev", brief: "Fix the counter across the link", name: "link fix" },
          api,
          BG,
        );
        assert.equal(delegatedResult.isError, undefined, "delegate_to_agent must not throw across the link");
        const delegated = delegatedResult.structuredOutput as DelegationToolView;
        assert.equal(delegated.status, "running");
        assert.equal(delegated.name, "link fix", "PR #19: name forwarded across the link");
        assert.equal(delegated.archivedAt, null);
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

        // PR #19: archive_delegation across the link (the first delegation
        // is done), then list-mode includeArchived filtering across it.
        const archivedResult = await toolOf("archive_delegation").execute({ execId: delegated.execId }, api, BG);
        assert.equal(archivedResult.isError, undefined, "archive_delegation must not throw across the link");
        const archived = archivedResult.structuredOutput as DelegationToolView;
        assert.equal(archived.status, "done");
        assert.equal(archived.name, "link fix");
        assert.equal(typeof archived.archivedAt, "number");

        const listedDefault = await toolOf("check_delegation").execute({}, api, BG);
        const listedDefaultIds = (
          listedDefault.structuredOutput as { delegations: DelegationToolView[] }
        ).delegations.map((entry) => entry.execId);
        assert.ok(!listedDefaultIds.includes(delegated.execId), "archived excluded from the default list");
        assert.ok(listedDefaultIds.includes(second.execId), "unarchived still listed");

        const listedAll = await toolOf("check_delegation").execute({ includeArchived: true }, api, BG);
        const listedAllIds = (
          listedAll.structuredOutput as { delegations: DelegationToolView[] }
        ).delegations.map((entry) => entry.execId);
        assert.ok(listedAllIds.includes(delegated.execId), "includeArchived brings the archived row back");

        // PR #19: the UI bridge archiveDelegation across the real link.
        const thirdResult = await toolOf("delegate_to_agent").execute(
          { role: "dev", brief: "Third brief for UI archive", name: "ui archive" },
          api,
          BG,
        );
        const third = thirdResult.structuredOutput as DelegationToolView;
        assert.equal(third.status, "running");
        assert.ok(third.execSession);
        tmp.fakeHost.controlFor(third.execSession).setAnswerText("Third done");
        await tmp.server.reconcileDelegations();
        const uiRef = (await hostB.get(WorkbenchUiContract, {}, BG)) as Record<
          string,
          (args: Record<string, unknown>, ctx: object) => Promise<unknown>
        >;
        assert.equal(typeof uiRef["archiveDelegation"], "function", "UI reference carries archiveDelegation");
        const uiArchived = (await uiRef["archiveDelegation"]!(
          { botId: "planner", execId: third.execId },
          BG,
        )) as DelegationToolView;
        assert.equal(uiArchived.status, "done");
        assert.equal(uiArchived.name, "ui archive");
        assert.equal(typeof uiArchived.archivedAt, "number", "UI archiveDelegation crossed the link");

        assert.deepEqual(hostErrors, []);
      } finally {
        await hostB?.close().catch(() => undefined);
        await hostA?.close().catch(() => undefined);
        tmp.cleanup();
      }
    },
  );

  it(
    "MF1: the DEFAULT server facet wires a real Pi Roam SessionHost from ServerRuntime/SessionControl providers",
    {
      skip:
        realChord === null || piRoamPeer === null || piRoamServerPeer === null || piRoamSessionsPeer === null,
      timeout: 30_000,
    },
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
      const peer = piRoamPeer as unknown as {
        Server(): unknown;
        BACKGROUND_CONTEXT: object;
        constant(value: unknown): unknown;
        plugin(name: string): {
          table(name: string, declaration: Record<string, unknown>): unknown;
        };
        str(): unknown;
        query(table: unknown): { where(predicate: (row: any) => unknown): unknown };
        eq(left: unknown, right: unknown): unknown;
        openStore(backend: unknown, context: unknown): Promise<{ close(context: unknown): Promise<void> }>;
        sqliteBackend(database: unknown): unknown;
        openNodeSqliteDatabase(path: string): Promise<unknown>;
      };
      const BG = peer.BACKGROUND_CONTEXT;
      assert.equal(typeof peer.constant, "function", "peer constant() watchable factory present");

      interface CapturedExtension {
        tools?: Array<{
          name: string;
          execute(
            args: Record<string, unknown>,
            api: object,
            context: unknown,
          ): Promise<{ isError?: boolean; structuredOutput?: unknown }>;
        }>;
      }
      interface DelegationToolView {
        status: string;
        execId: string;
        execSession: string | null;
        delivered: boolean;
      }

      // Seed the registry the DEFAULT facet's own server will open: the
      // facet constructs its WorkbenchServer itself (no injected mock).
      const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-mf1-"));
      const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-mf1-proj-"));
      const BOT_SESSION = "bot-session-mf1";
      const seedStore = new WorkbenchStore({ dataDir });
      seedStore.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: projectDir });
      seedStore.registerBot({ botId: "planner", name: "planner", workspaceId: "ws-a", mainModel: "acme/dev-1" });
      seedStore.bindBotSessionId("planner", BOT_SESSION);
      seedStore.close();

      // Real-shaped providers on the server host: a ServerRuntime value
      // whose host.root reaches SessionControl/Workspace by contract
      // name, and a Things object whose makeWorkspace makes sessions.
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
      const madeSessions = new Map<string, { id: string; name: string }>();
      // Real chord validates the whole Things implementation at raise
      // time (every declared method a function, state members present),
      // so enumerate the installed contract's methods from its shipped
      // .d.ts and stub them, overriding pi/makeWorkspace with the fake.
      const thingsImpl: Record<string, unknown> = {
        restoring: peer.constant(false),
        stuckRestore: peer.constant(null),
      };
      // The Things contract's `kept` queries member must come from
      // self.queries over a declared table (chord raises otherwise):
      // declare a minimal kept-rows table for the fake.
      const KeptRows = peer.plugin("lihui.workbench.mf1-test").table("kept", {
        version: 1,
        columns: {
          thing: peer.str(),
          kind: peer.str(),
          keeper: peer.str(),
          layer: peer.str(),
          file: peer.str(),
        },
        key: ["thing"],
      });
      {
        const entry = realpathSync(fileURLToPath(import.meta.resolve("@earendil-works/pi-roam/v1/server")));
        const dts = readFileSync(join(dirname(entry), "..", "..", "things", "contract.server.d.ts"), "utf8");
        const start = dts.indexOf("export declare const Things:");
        const rest = dts.slice(start);
        const end = rest.indexOf("\nexport declare const", 1);
        const slice = end > 0 ? rest.slice(0, end) : rest;
        const methodNames = [
          ...slice.matchAll(/readonly (\w+): import\("@earendil-works\/pi-roam\/v1"\)\.Method/g),
        ].map((match) => match[1]);
        assert.ok(methodNames.length > 10, "Things contract methods enumerated from the installed peer");
        for (const name of methodNames) {
          if (name === undefined) continue;
          thingsImpl[name] = async () => {
            throw new Error(`fake Things.${name} not implemented`);
          };
        }
      }
      const fakeThings = {
        ...thingsImpl,
        pi: async () => "pi-ws-mf1",
        makeWorkspace: async (args: Record<string, unknown>) => {
          madeArgs.push(args);
          const id = `exec-session-${madeArgs.length}`;
          madeSessions.set(String(args.name), { id, name: String(args.name) });
          return { workspace: id };
        },
      };
      const fakeRoot = {
        get: async (contract: unknown, params: Record<string, string>) => {
          const name = (contract as { name?: unknown })?.name;
          if (name === "pi.sessions.control") {
            const control = controlFor(params.session ?? "");
            return {
              send: (args: never) => control.send(args),
              answer: (args: never) => control.answer(args),
              stop: (args: never) => control.stop(args),
            };
          }
          if (name === "pi.things.workspace") {
            return {
              children: {
                watch: async () => ({
                  value: {
                    rows: [...madeSessions.values()].map((session) => ({
                      workspace: session.id,
                      name: session.name,
                      kind: "pi.sessions.session",
                      leaf: true,
                      presence: { kind: "inert" },
                    })),
                  },
                  stop: () => undefined,
                }),
              },
            };
          }
          if (name === "pi.things.one") {
            // The seeded ThisDevice thing: the local machine id.
            return { thing: { value: "this-device-mf1" } };
          }
          throw new Error(`unexpected root contract ${String(name)}`);
        },
      };
      const fakeRuntime = {
        host: { root: async (fn: (root: unknown) => Promise<unknown>) => fn(fakeRoot) },
        dataDir,
        machine: { user: "tester", hostname: "mf1-host" },
      };

      const hostErrors: string[] = [];
      const onError = (error: { error?: { message?: string }; message?: string }): void => {
        hostErrors.push(error.error?.message ?? error.message ?? "host error");
      };
      let hostA: Awaited<ReturnType<typeof chord.createHost>> | undefined;
      let hostB: Awaited<ReturnType<typeof chord.createHost>> | undefined;
      let chordStore: { close(context: unknown): Promise<void> } | undefined;
      try {
        // A real chord store, so the fake Things table can persist (as
        // pi-roam's own test hosts provide).
        const openNodeSqliteDatabase = (
          piRoamServerPeer as unknown as { openNodeSqliteDatabase?: (path: string) => Promise<unknown> }
        ).openNodeSqliteDatabase;
        assert.equal(typeof openNodeSqliteDatabase, "function", "peer openNodeSqliteDatabase present");
        chordStore = await peer.openStore(
          peer.sqliteBackend(await openNodeSqliteDatabase!(join(dataDir, "chord-store.sqlite"))),
          BG,
        );
        hostA = chord.createHost({
          address: peer.Server(),
          principal: { kind: "host-a" },
          onError,
          readyTimeout: 5000,
          store: chordStore,
        });
        const providersFacet = chord.defineFacet((host) => {
          host.serve(ServerRuntimeToken, { compose: () => fakeRuntime });
          // PR #8: the default facet now captures `OneThing` in its
          // factory window (as real Pi serves it); serve it here too
          // or chord leaves the bridge factory waiting on it.
          host.serve(piRoamServerPeer!.OneThing, () => ({ thing: peer.constant("this-device-mf1") }));
          host.serve(piRoamServerPeer!.Things, (_params: unknown, self: any) => {
            const rows = self.table(KeptRows);
            return {
              ...fakeThings,
              kept: self.queries(
                rows,
                {
                  map: (row: { thing: string; kind: string; keeper: string; layer: string; file: string }) => ({
                    thing: row.thing,
                    kind: row.kind,
                    kept: { keeper: row.keeper, layer: row.layer, file: row.file },
                  }),
                },
                {
                  ofKeeper: ({ keeper }: { keeper: string }) =>
                    peer.query(KeptRows).where((row: any) => peer.eq(row.keeper, keeper)),
                },
              ),
            };
          });
        });
        const serverLoad = await hostA.load(
          [
            { name: "lihui.workbench.providers", facet: providersFacet },
            {
              name: "lihui.workbench.server",
              facet: createDefaultServerFacet({ dataDir, delegationReconcileIntervalMs: 25 }),
            },
          ],
          BG,
        );
        assert.deepEqual(serverLoad.failed, []);

        const conversation = new FakeConversation(BOT_SESSION, [
          { role: "system", content: "You are Planner.", timestamp: 1 },
          { role: "user", content: "delegate via the default facet", timestamp: 2 },
        ]);
        const harness = new FakeHarness(conversation);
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
          host.serve(WorkerRuntime, { compose: () => ({ session: BOT_SESSION }) });
        });
        const workerRealFacet = chord.defineFacet((host, _self) => {
          setupWorkerFacet(host as never, { harness, sessionId: BOT_SESSION, primaryConversationId: BOT_SESSION });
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
        const api = { conversationId: BOT_SESSION, now: () => 0 };
        const toolOf = (name: string) => {
          const tool = extension.tools?.find((candidate) => candidate.name === name);
          assert.ok(tool, `tool ${name} must be registered across the link`);
          return tool;
        };

        // delegate_to_agent through the DEFAULT facet: real makeWorkspace
        // on the fake Things, brief via SessionControl root.
        const delegatedResult = await toolOf("delegate_to_agent").execute(
          { role: "dev", brief: "MF1 default facet brief" },
          api,
          BG,
        );
        assert.equal(delegatedResult.isError, undefined, "delegate_to_agent must not throw across the link");
        const delegated = delegatedResult.structuredOutput as DelegationToolView & { error?: string | null };
        assert.equal(
          delegated.status,
          "running",
          `default facet dispatched instead of leaving the row creating (error=${JSON.stringify(delegated.error)})`,
        );
        assert.ok(delegated.execSession);
        assert.equal(madeArgs.length, 1, "exactly one session made on the host");
        assert.equal(madeArgs[0]?.name, `workbench-exec-${delegated.execId}`);
        assert.equal(madeArgs[0]?.kind, "pi.sessions.session");
        assert.equal(madeArgs[0]?.workspace, "pi-ws-mf1");
        assert.deepEqual((madeArgs[0]?.input as { model?: unknown })?.model, {
          provider: "acme",
          model: "dev-1",
          thinking: "medium",
        });
        // MF-A: the workspace folder is bound on the local machine — never location: null.
        assert.deepEqual((madeArgs[0]?.input as { location?: unknown })?.location, {
          kind: "folder",
          location: { machine: "this-device-mf1", folder: projectDir },
        });
        assert.deepEqual(madeArgs[0]?.by, { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" });
        const execControl = controlFor(delegated.execSession ?? "");
        assert.equal(execControl.inputsWithRequestId(delegated.execId).length, 1, "brief placed once via SessionControl");

        // The facet's own reconciler timer (25ms) finishes + delivers —
        // the test never calls reconcileDelegations (it cannot: the
        // server is facet-internal), proving MF1 + MF2 together.
        // PR #19: the notice defers while the Bot session reads
        // `working` (and an execId check would then account for it
        // instead of the push) — idle Bot, as when the Bot is waiting.
        controlFor(BOT_SESSION).setAnswerResult({ state: "idle", answers: [] });
        execControl.setAnswerText("Finished via the default facet");
        const deadline = Date.now() + 10_000;
        let checked: DelegationToolView | null = null;
        while (Date.now() < deadline) {
          const result = await toolOf("check_delegation").execute({ execId: delegated.execId }, api, BG);
          assert.equal(result.isError, undefined);
          checked = (result.structuredOutput as { delegation: DelegationToolView | null }).delegation;
          if (checked?.delivered === true) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(checked?.status, "done");
        assert.equal(checked?.delivered, true, "timer reconciler delivered without any manual sweep");
        assert.equal(controlFor(BOT_SESSION).inputsWithRequestId(`result:${delegated.execId}`).length, 1);

        // cancel_delegation through the default facet stops the exec session.
        const secondResult = await toolOf("delegate_to_agent").execute(
          { role: "research", brief: "Second brief to cancel" },
          api,
          BG,
        );
        const second = secondResult.structuredOutput as DelegationToolView;
        assert.equal(second.status, "running");
        const cancelledResult = await toolOf("cancel_delegation").execute({ execId: second.execId }, api, BG);
        assert.equal(cancelledResult.isError, undefined);
        assert.equal((cancelledResult.structuredOutput as DelegationToolView).status, "cancelled");
        assert.equal(controlFor(second.execSession ?? "").stopCalls.length, 1);

        assert.deepEqual(hostErrors, []);
      } finally {
        await hostB?.close().catch(() => undefined);
        await hostA?.close().catch(() => undefined);
        await chordStore?.close(BG).catch(() => undefined);
        rmSync(dataDir, { recursive: true, force: true });
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "PR #20: a captured host reports not alive (or released-classified errors) after its Served instance ends on real chord",
    {
      skip:
        realChord === null || piRoamPeer === null || piRoamServerPeer === null || piRoamSessionsPeer === null,
      timeout: 30_000,
    },
    async () => {
      // Real-peer probe (PR #20 §1.3/§4.7), verified during
      // development in /tmp/pi-roam-probe on
      // @earendil-works/pi-roam@1.11.0: after the Served instance
      // ends (host close here), the captured `Things` reference's
      // `state.value` flips to
      // `{ kind: "ended", error: { code: "released", reason: "ended",
      // message: "pi.things.things: ended" } }` and calls reject
      // with `code: "released"` — while the `ServerRuntime`
      // registry handle's `.value` KEEPS returning the runtime
      // (the stale-instance bug). This test asserts the captured
      // host observes the release via `isAlive()`, falling back to
      // released-error classification if state were unobservable.
      const chord = (await import(realChord!.indexUrl)) as {
        createHost(options: Record<string, unknown>): {
          load(facets: unknown[], context: unknown): Promise<{ failed: Array<{ plugin: string }> }>;
          get(type: unknown, params: unknown, context: unknown): Promise<unknown>;
          close(): Promise<void>;
        };
        defineFacet(setup: (host: { serve(type: unknown, impl: unknown): void }, self: unknown) => void): {
          setup: (host: never, self: never) => void;
        };
      };
      const peer = piRoamPeer as unknown as {
        Server(): unknown;
        BACKGROUND_CONTEXT: object;
        constant(value: unknown): unknown;
        plugin(name: string): {
          table(name: string, declaration: Record<string, unknown>): unknown;
        };
        str(): unknown;
        query(table: unknown): { where(predicate: (row: any) => unknown): unknown };
        eq(left: unknown, right: unknown): unknown;
        openStore(backend: unknown, context: unknown): Promise<{ close(context: unknown): Promise<void> }>;
        sqliteBackend(database: unknown): unknown;
        openNodeSqliteDatabase(path: string): Promise<unknown>;
      };
      const BG = peer.BACKGROUND_CONTEXT;

      const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-pr20-"));
      const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-pr20-proj-"));
      const BOT_SESSION = "bot-session-pr20";
      const seedStore = new WorkbenchStore({ dataDir });
      seedStore.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: projectDir });
      seedStore.registerBot({ botId: "planner", name: "planner", workspaceId: "ws-a", mainModel: "acme/dev-1" });
      seedStore.bindBotSessionId("planner", BOT_SESSION);
      seedStore.close();

      // Real-shaped fake Things (same enumeration as MF1: real chord
      // validates the whole implementation at raise time).
      const thingsImpl: Record<string, unknown> = {
        restoring: peer.constant(false),
        stuckRestore: peer.constant(null),
      };
      const KeptRows = peer.plugin("lihui.workbench.pr20-test").table("kept", {
        version: 1,
        columns: {
          thing: peer.str(),
          kind: peer.str(),
          keeper: peer.str(),
          layer: peer.str(),
          file: peer.str(),
        },
        key: ["thing"],
      });
      {
        const entry = realpathSync(fileURLToPath(import.meta.resolve("@earendil-works/pi-roam/v1/server")));
        const dts = readFileSync(join(dirname(entry), "..", "..", "things", "contract.server.d.ts"), "utf8");
        const start = dts.indexOf("export declare const Things:");
        const rest = dts.slice(start);
        const end = rest.indexOf("\nexport declare const", 1);
        const slice = end > 0 ? rest.slice(0, end) : rest;
        const methodNames = [
          ...slice.matchAll(/readonly (\w+): import\("@earendil-works\/pi-roam\/v1"\)\.Method/g),
        ].map((match) => match[1]);
        assert.ok(methodNames.length > 10, "Things contract methods enumerated from the installed peer");
        for (const name of methodNames) {
          if (name === undefined) continue;
          thingsImpl[name] = async () => {
            throw new Error(`fake Things.${name} not implemented`);
          };
        }
      }
      const fakeThings = {
        ...thingsImpl,
        pi: async () => "pi-ws-pr20",
        makeWorkspace: async (args: Record<string, unknown>) => ({
          workspace: `sess-pr20-${String(args.name)}`,
        }),
      };
      const fakeRoot = {
        get: async (contract: unknown, params: Record<string, string>) => {
          const name = (contract as { name?: unknown })?.name;
          void params;
          if (name === "pi.things.one") {
            return { thing: { value: "machine-pr20" } };
          }
          if (name === "pi.things.workspace") {
            return {
              children: {
                watch: async () => ({
                  value: { rows: [] },
                  stop: () => undefined,
                }),
              },
            };
          }
          throw new Error(`unexpected root contract ${String(name)}`);
        },
      };
      const fakeRuntime = {
        host: { root: async (fn: (root: unknown) => Promise<unknown>) => fn(fakeRoot) },
        dataDir,
      };

      const capturedHosts: Array<ReturnType<typeof sessionHostForPartSelf>> = [];
      const hostErrors: string[] = [];
      const onError = (error: { error?: { message?: string }; message?: string }): void => {
        hostErrors.push(error.error?.message ?? error.message ?? "host error");
      };
      let hostA: Awaited<ReturnType<typeof chord.createHost>> | undefined;
      let chordStore: { close(context: unknown): Promise<void> } | undefined;
      try {
        const openNodeSqliteDatabase = (
          piRoamServerPeer as unknown as { openNodeSqliteDatabase?: (path: string) => Promise<unknown> }
        ).openNodeSqliteDatabase;
        assert.equal(typeof openNodeSqliteDatabase, "function", "peer openNodeSqliteDatabase present");
        chordStore = await peer.openStore(
          peer.sqliteBackend(await openNodeSqliteDatabase!(join(dataDir, "chord-store.sqlite"))),
          BG,
        );
        hostA = chord.createHost({
          address: peer.Server(),
          principal: { kind: "host-a" },
          onError,
          readyTimeout: 5000,
          store: chordStore,
        });
        const providersFacet = chord.defineFacet((host) => {
          host.serve(ServerRuntimeToken, { compose: () => fakeRuntime });
          host.serve(piRoamServerPeer!.OneThing, () => ({ thing: peer.constant("machine-pr20") }));
          host.serve(piRoamServerPeer!.Things, (_params: unknown, self: any) => {
            const rows = self.table(KeptRows);
            return {
              ...fakeThings,
              kept: self.queries(
                rows,
                {
                  map: (row: { thing: string; kind: string; keeper: string; layer: string; file: string }) => ({
                    thing: row.thing,
                    kind: row.kind,
                    kept: { keeper: row.keeper, layer: row.layer, file: row.file },
                  }),
                },
                {
                  ofKeeper: ({ keeper }: { keeper: string }) =>
                    peer.query(KeptRows).where((row: any) => peer.eq(row.keeper, keeper)),
                },
              ),
            };
          });
        });
        const serverLoad = await hostA.load(
          [
            { name: "lihui.workbench.providers", facet: providersFacet },
            {
              name: "lihui.workbench.server",
              facet: createDefaultServerFacet({
                dataDir,
                delegationReconcileIntervalMs: 0,
                idleSweepIntervalMs: 0,
                memoryLoopIntervalMs: 0,
                sessionHostForSelf: (self) => {
                  const sessionHost = sessionHostForPartSelf(self);
                  capturedHosts.push(sessionHost);
                  return sessionHost;
                },
              }),
            },
          ],
          BG,
        );
        assert.deepEqual(serverLoad.failed, []);

        // Mounting the bridge instance runs its factory, which
        // captures this instance's host from its PartSelf.
        await hostA.get(WorkbenchBridgeContract, { session: BOT_SESSION }, BG);
        const captured = capturedHosts.filter((h) => h !== undefined);
        assert.ok(captured.length >= 1, "the Served instance built and captured its session host");
        const sessionHost = captured[captured.length - 1]!;
        assert.equal(sessionHost.isAlive?.(), true, "host alive while its instance is mounted");
        const made = await sessionHost.makeWorkspace({
          name: "pr20-probe",
          model: null,
          location: projectDir,
          shared: false,
        });
        assert.ok(made.sessionId, "makeWorkspace works on the live instance");

        // End the instance (host close ends every served instance
        // on it, releasing their captured handles).
        await hostA.close();
        hostA = undefined;
        await new Promise((resolve) => setTimeout(resolve, 100));

        let aliveAfter: boolean | undefined;
        try {
          aliveAfter = sessionHost.isAlive?.();
        } catch {
          aliveAfter = false;
        }
        let errorAfter: unknown;
        try {
          await sessionHost.makeWorkspace({
            name: "pr20-probe-after",
            model: null,
            location: projectDir,
            shared: false,
          });
        } catch (error) {
          errorAfter = error;
        }
        assert.ok(
          aliveAfter === false || isReleasedHandleError(errorAfter),
          `captured host must observe the release (alive=${String(aliveAfter)}, error=${errorMessageOf(errorAfter)})`,
        );
        function errorMessageOf(error: unknown): string {
          return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        }
      } finally {
        await hostA?.close().catch(() => undefined);
        await chordStore?.close(BG).catch(() => undefined);
        rmSync(dataDir, { recursive: true, force: true });
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "PR #8: buildProductionWorkbenchServer reads ServerRuntime lazily and captures OneThing in the factory window",
    {
      skip: piRoamServerPeer === null || piRoamSessionsPeer === null,
      timeout: 30_000,
    },
    async () => {
      // A factory-window fake self: `registry` returns a LIVE handle
      // whose `.value` starts undefined (runtime not yet composed)
      // and is populated later; `get` records the factory captures.
      interface FakeSelfHandle {
        getCalls: Array<{ type: unknown; params: unknown }>;
        setRuntime(value: unknown): void;
        self: unknown;
      }
      const makeFakeSelf = (fallbackRef: unknown): FakeSelfHandle => {
        let runtimeValue: unknown;
        const handle = {
          get value(): unknown {
            return runtimeValue;
          },
        };
        const getCalls: FakeSelfHandle["getCalls"] = [];
        const things = {
          pi: async () => "pi-ws-lazy",
          makeWorkspace: async (args: Record<string, unknown>) => {
            madeArgs.push(args);
            return { workspace: `sess-${madeArgs.length}` };
          },
        };
        const self = {
          registry: (_token: unknown) => handle,
          get: (type: unknown, params: unknown) => {
            getCalls.push({ type, params });
            if (type === piRoamServerPeer!.Things) return things;
            if (type === piRoamServerPeer!.OneThing) return fallbackRef;
            throw new Error(`unexpected self.get type ${String((type as { name?: unknown })?.name)}`);
          },
          contribute: () => undefined,
        };
        return {
          getCalls,
          setRuntime(value: unknown) {
            runtimeValue = value;
          },
          self,
        };
      };

      const madeArgs: Array<Record<string, unknown>> = [];
      const agentCalls: Array<Record<string, unknown>> = [];
      class LazyHost {
        #hostState = {
          root: {
            get: async (_contract: unknown, params: Record<string, unknown>) => {
              if ("session" in params) {
                return {
                  send: async () => null,
                  answer: async () => ({ state: "idle", answers: [] }),
                  stop: async () => ({ stopped: false }),
                };
              }
              if ("from" in params) {
                return {
                  list: {
                    watch: async () => ({
                      value: { rows: [{ thing: "agent-1", hidden: false }] },
                      stop: () => undefined,
                    }),
                  },
                };
              }
              if ("thing" in params) {
                return {
                  setCompaction: async (args: Record<string, unknown>) => {
                    agentCalls.push(args);
                  },
                };
              }
              if (typeof params["kind"] === "string") return { thing: { value: "machine-root-lazy" } };
              throw new Error("unexpected root get params");
            },
          },
        };
        async root(fn: (root: unknown) => Promise<unknown>): Promise<unknown> {
          return fn(this.#hostState.root);
        }
      }

      // Case A: fallback machine empty + runtime absent at factory time.
      let fallbackMachine = "";
      const fallbackRef = {
        get thing() {
          return { value: fallbackMachine };
        },
      };
      const fakeA = makeFakeSelf(fallbackRef);
      const dataDirA = mkdtempSync(join(tmpdir(), "pi-workbench-pr8-lazy-a-"));
      const projectDirA = mkdtempSync(join(tmpdir(), "pi-workbench-pr8-lazy-proj-a-"));
      const serverA = buildProductionWorkbenchServer(fakeA.self as never, {
        dataDir: dataDirA,
        delegationReconcileIntervalMs: 0,
      });
      try {
        assert.ok(
          fakeA.getCalls.some((call) => call.type === piRoamServerPeer!.OneThing),
          "OneThing captured in the factory window via self.get",
        );
        const capturedKind = fakeA.getCalls.find((call) => call.type === piRoamServerPeer!.OneThing)?.params as {
          kind?: unknown;
        };
        const expectedKind = (piRoamEnvironmentsPeer?.ThisDevice as { name?: unknown } | undefined)?.name;
        if (typeof expectedKind === "string") assert.equal(capturedKind?.kind, expectedKind);

        await assert.rejects(
          () =>
            serverA.createWorkspaceBot({
              workspace: { workspaceId: "ws-a", name: "A", dir: projectDirA },
              bot: { botId: "pm", name: "PM", workspaceId: "ws-a" },
            }),
          /Cannot bind session "PM" to workspace folder .*\(last error: .*host\.root/,
        );
        assert.equal(madeArgs.length, 0, "no session made while the runtime is absent");
        // PR #9 rollback: the failed create left NO rows behind (the
        // Bot was never bound), so the same ids can be retried cleanly
        // instead of dying on "Bot already registered".
        assert.equal(serverA.store.getBot("pm"), undefined, "failed createWorkspaceBot rolls back the Bot row");
        assert.equal(serverA.store.getWorkspace("ws-a"), undefined, "…and the workspace row it created");

        // Populate the registry handle AFTER factory init: the same
        // server (same session host) must now resolve and bind on retry.
        fakeA.setRuntime({ host: new LazyHost() });
        const retried = await serverA.createWorkspaceBot({
          workspace: { workspaceId: "ws-a", name: "A", dir: projectDirA },
          bot: { botId: "pm", name: "PM", workspaceId: "ws-a" },
        });
        const bot = retried.bot;
        assert.ok(bot.sessionId);
        assert.deepEqual((madeArgs[0]?.["input"] as { location?: unknown })?.location, {
          kind: "folder",
          location: { machine: "machine-root-lazy", folder: projectDirA },
        });
      } finally {
        serverA.close();
        rmSync(dataDirA, { recursive: true, force: true });
        rmSync(projectDirA, { recursive: true, force: true });
      }

      // Case B: runtime never populated — the factory-captured
      // OneThing fallback alone resolves the machine (dynamically)
      // and the Bot session is made+bound to the folder. (The
      // follow-up setCompaction still needs the runtime root and
      // surfaces that failure, but the binding already persisted —
      // asserted via the store + made args. PR #9: a bound Bot row is
      // deliberately NOT rolled back — the rail's clickable retry
      // finishes initialization against this same bound session.)
      fallbackMachine = "machine-fallback-lazy";
      const fakeB = makeFakeSelf(fallbackRef);
      const dataDirB = mkdtempSync(join(tmpdir(), "pi-workbench-pr8-lazy-b-"));
      const projectDirB = mkdtempSync(join(tmpdir(), "pi-workbench-pr8-lazy-proj-b-"));
      const serverB = buildProductionWorkbenchServer(fakeB.self as never, {
        dataDir: dataDirB,
        delegationReconcileIntervalMs: 0,
      });
      try {
        const madeBefore = madeArgs.length;
        await assert.rejects(
          () =>
            serverB.createWorkspaceBot({
              workspace: { workspaceId: "ws-a", name: "A", dir: projectDirB },
              bot: { botId: "pm", name: "PM", workspaceId: "ws-a" },
            }),
          /no ServerRuntime host\.root/,
        );
        assert.deepEqual((madeArgs[madeBefore]?.["input"] as { location?: unknown })?.location, {
          kind: "folder",
          location: { machine: "machine-fallback-lazy", folder: projectDirB },
        });
        assert.ok(serverB.store.getBot("pm")?.sessionId, "session bound via the fallback machine");
      } finally {
        serverB.close();
        rmSync(dataDirB, { recursive: true, force: true });
        rmSync(projectDirB, { recursive: true, force: true });
      }
    },
  );

  it(
    "PR #8: default server facet creates a Bot session bound to a local workspace folder (real chord)",
    {
      skip:
        realChord === null || piRoamPeer === null || piRoamServerPeer === null || piRoamSessionsPeer === null,
      timeout: 30_000,
    },
    async () => {
      const chord = (await import(realChord!.indexUrl)) as {
        createHost(options: Record<string, unknown>): {
          load(facets: unknown[], context: unknown): Promise<{ failed: Array<{ plugin: string }> }>;
          get(type: unknown, params: unknown, context: unknown): Promise<unknown>;
          accept(link: unknown, options: unknown, context: unknown): void;
          connect(link: unknown, options: unknown, context: unknown): void;
          close(): Promise<void>;
        };
        memoryLinkPair(): [unknown, unknown];
      };
      const peer = piRoamPeer as unknown as {
        BACKGROUND_CONTEXT: object;
        constant(value: unknown): unknown;
        plugin(name: string): {
          table(name: string, declaration: Record<string, unknown>): unknown;
        };
        str(): unknown;
        query(table: unknown): { where(predicate: (row: any) => unknown): unknown };
        eq(left: unknown, right: unknown): unknown;
        openStore(backend: unknown, context: unknown): Promise<{ close(context: unknown): Promise<void> }>;
        sqliteBackend(database: unknown): unknown;
        openNodeSqliteDatabase(path: string): Promise<unknown>;
      };
      const BG = peer.BACKGROUND_CONTEXT;

      const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-pr8-bot-"));
      const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-pr8-bot-proj-"));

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
      const madeSessions = new Map<string, { id: string; name: string }>();
      const agentCalls: Array<Record<string, unknown>> = [];

      // Real `#private`-field chord shapes for the runtime root: a
      // detached `host.root(...)` or `ctx.get(...)` throws TypeError
      // through the REAL adapter + default facet below.
      class PeerCtx {
        #ctxState = { getCalls: 0 };
        async get(_contract: unknown, params: Record<string, unknown>): Promise<unknown> {
          this.#ctxState.getCalls += 1;
          if ("session" in params) {
            const control = controlFor(String(params["session"] ?? ""));
            return {
              send: (args: never) => control.send(args),
              answer: (args: never) => control.answer(args),
              stop: (args: never) => control.stop(args),
            };
          }
          if ("from" in params) {
            return {
              list: {
                watch: async () => ({
                  value: { rows: [{ thing: "agent-thing-1", hidden: false }] },
                  stop: () => undefined,
                }),
              },
            };
          }
          if ("thing" in params) {
            return {
              setCompaction: async (args: Record<string, unknown>) => {
                agentCalls.push(args);
              },
            };
          }
          if ("workspace" in params) {
            return {
              children: {
                watch: async () => ({
                  value: {
                    rows: [...madeSessions.values()].map((session) => ({
                      workspace: session.id,
                      name: session.name,
                      kind: "pi.sessions.session",
                      leaf: true,
                      presence: { kind: "inert" },
                    })),
                  },
                  stop: () => undefined,
                }),
              },
            };
          }
          if (typeof params["kind"] === "string") return { thing: { value: "this-device-pr8" } };
          throw new Error("unexpected root get params");
        }
      }
      class PeerHost {
        #hostState: { rootCtx: PeerCtx };
        constructor(rootCtx: PeerCtx) {
          this.#hostState = { rootCtx };
        }
        async root(fn: (root: PeerCtx) => Promise<unknown>, _ctx: unknown): Promise<unknown> {
          return fn(this.#hostState.rootCtx);
        }
      }
      const fakeRuntime = {
        host: new PeerHost(new PeerCtx()),
        dataDir,
        machine: { user: "tester", hostname: "pr8-host" },
      };

      // Real chord validates the whole Things implementation at raise
      // time, so enumerate the installed contract's methods from its
      // shipped .d.ts and stub them (same as MF1).
      const thingsImpl: Record<string, unknown> = {
        restoring: peer.constant(false),
        stuckRestore: peer.constant(null),
      };
      const KeptRows = peer.plugin("lihui.workbench.pr8-test").table("kept", {
        version: 1,
        columns: {
          thing: peer.str(),
          kind: peer.str(),
          keeper: peer.str(),
          layer: peer.str(),
          file: peer.str(),
        },
        key: ["thing"],
      });
      {
        const entry = realpathSync(fileURLToPath(import.meta.resolve("@earendil-works/pi-roam/v1/server")));
        const dts = readFileSync(join(dirname(entry), "..", "..", "things", "contract.server.d.ts"), "utf8");
        const start = dts.indexOf("export declare const Things:");
        const rest = dts.slice(start);
        const end = rest.indexOf("\nexport declare const", 1);
        const slice = end > 0 ? rest.slice(0, end) : rest;
        const methodNames = [
          ...slice.matchAll(/readonly (\w+): import\("@earendil-works\/pi-roam\/v1"\)\.Method/g),
        ].map((match) => match[1]);
        assert.ok(methodNames.length > 10, "Things contract methods enumerated from the installed peer");
        for (const name of methodNames) {
          if (name === undefined) continue;
          thingsImpl[name] = async () => {
            throw new Error(`fake Things.${name} not implemented`);
          };
        }
      }
      const fakeThings = {
        ...thingsImpl,
        pi: async () => "pi-ws-pr8",
        makeWorkspace: async (args: Record<string, unknown>) => {
          madeArgs.push(args);
          const id = `bot-session-pr8-${madeArgs.length}`;
          madeSessions.set(String(args.name), { id, name: String(args.name) });
          return { workspace: id };
        },
      };

      const hostErrors: string[] = [];
      const onError = (error: { error?: { message?: string }; message?: string }): void => {
        hostErrors.push(error.error?.message ?? error.message ?? "host error");
      };
      let hostA: Awaited<ReturnType<typeof chord.createHost>> | undefined;
      let hostB: Awaited<ReturnType<typeof chord.createHost>> | undefined;
      let chordStore: { close(context: unknown): Promise<void> } | undefined;
      try {
        const openNodeSqliteDatabase = (
          piRoamServerPeer as unknown as { openNodeSqliteDatabase?: (path: string) => Promise<unknown> }
        ).openNodeSqliteDatabase;
        assert.equal(typeof openNodeSqliteDatabase, "function", "peer openNodeSqliteDatabase present");
        chordStore = await peer.openStore(
          peer.sqliteBackend(await openNodeSqliteDatabase!(join(dataDir, "chord-store.sqlite"))),
          BG,
        );
        hostA = chord.createHost({
          address: (piRoamPeer as unknown as { Server(): unknown }).Server(),
          principal: { kind: "host-a" },
          onError,
          readyTimeout: 5000,
          store: chordStore,
        });
        const providersFacet = (chord as unknown as {
          defineFacet(setup: (host: { serve(type: unknown, impl: unknown): void }) => void): unknown;
        }).defineFacet((host) => {
          host.serve(ServerRuntimeToken, { compose: () => fakeRuntime });
          // PR #8: serve OneThing too (the default facet captures it
          // in its factory window, as real Pi serves it).
          host.serve(piRoamServerPeer!.OneThing, () => ({ thing: peer.constant("this-device-pr8") }));
          host.serve(piRoamServerPeer!.Things, (_params: unknown, self: any) => {
            const rows = self.table(KeptRows);
            return {
              ...fakeThings,
              kept: self.queries(
                rows,
                {
                  map: (row: { thing: string; kind: string; keeper: string; layer: string; file: string }) => ({
                    thing: row.thing,
                    kind: row.kind,
                    kept: { keeper: row.keeper, layer: row.layer, file: row.file },
                  }),
                },
                {
                  ofKeeper: ({ keeper }: { keeper: string }) =>
                    peer.query(KeptRows).where((row: any) => peer.eq(row.keeper, keeper)),
                },
              ),
            };
          });
        });
        const serverLoad = await hostA.load(
          [
            { name: "lihui.workbench.providers", facet: providersFacet },
            {
              name: "lihui.workbench.server",
              facet: createDefaultServerFacet({ dataDir, delegationReconcileIntervalMs: 25 }),
            },
          ],
          BG,
        );
        assert.deepEqual(serverLoad.failed, []);

        hostB = chord.createHost({ principal: { kind: "host-b" }, onError, readyTimeout: 5000 });
        const [linkA, linkB] = chord.memoryLinkPair();
        hostA.accept(linkA, { principal: { kind: "host-b" }, trusted: true }, BG);
        hostB.connect(linkB, { principal: { kind: "host-a" }, trusted: true }, BG);
        // Chord requires load() before get(), even with no facets (the
        // worker-side facets are not needed to call the UI bridge).
        assert.deepEqual(await hostB.load([], BG), { failed: [] });

        // Create the workspace + Bot through the UI bridge served by
        // the DEFAULT facet: the Bot's long-lived session is made via
        // the real adapter and bound to the local workspace folder.
        const uiRef = (await hostB.get(WorkbenchUiContract, {}, BG)) as Record<
          string,
          (args: Record<string, unknown>, ctx: object) => Promise<unknown>
        >;
        assert.equal(typeof uiRef["createWorkspaceBot"], "function");
        const created = (await uiRef["createWorkspaceBot"]!(
          {
            input: {
              workspace: { workspaceId: "ws-a", name: "A", dir: projectDir },
              bot: { botId: "pm", name: "PM", workspaceId: "ws-a", mainModel: "acme/dev-1" },
            },
          },
          BG,
        )) as { bot?: { sessionId?: unknown; botId?: unknown } };
        assert.equal(created?.bot?.botId, "pm");
        assert.equal(created?.bot?.sessionId, "bot-session-pr8-1");
        assert.equal(madeArgs.length, 1, "exactly one Bot session was made on the host");
        assert.equal(madeArgs[0]?.["name"], "PM");
        assert.deepEqual((madeArgs[0]?.["input"] as { location?: unknown })?.location, {
          kind: "folder",
          location: { machine: "this-device-pr8", folder: projectDir },
        });

        const snapshot = (await uiRef["workbenchSnapshot"]!({}, BG)) as {
          workspaces?: Array<{ bots?: Array<{ bot?: { botId?: unknown; sessionId?: unknown } }> }>;
        };
        assert.equal(snapshot?.workspaces?.[0]?.bots?.[0]?.bot?.botId, "pm");
        assert.equal(snapshot?.workspaces?.[0]?.bots?.[0]?.bot?.sessionId, "bot-session-pr8-1");

        // QA Round 4 P1: returning methods must deliver their VALUES
        // over the wire (single-arg method() = void broke this on
        // real cross-process IPC). botHeader + requestBotRollover are
        // representative returning UI methods.
        const header = (await uiRef["botHeader"]!({ sessionId: "bot-session-pr8-1" }, BG)) as {
          botId?: unknown;
          part?: unknown;
          epoch?: unknown;
        };
        assert.equal(header?.botId, "pm", "botHeader returns its value over Chord");
        assert.equal(typeof header?.part, "number");
        assert.equal(typeof header?.epoch, "number");
        const rollover = (await uiRef["requestBotRollover"]!(
          { sessionId: "bot-session-pr8-1", reason: "manual" },
          BG,
        )) as { pending_rollover?: unknown; part?: unknown };
        assert.equal(rollover?.pending_rollover, "manual", "requestBotRollover returns its record");
        assert.equal(typeof rollover?.part, "number");

        assert.deepEqual(hostErrors, []);
      } finally {
        await hostB?.close().catch(() => undefined);
        await hostA?.close().catch(() => undefined);
        await chordStore?.close(BG).catch(() => undefined);
        rmSync(dataDir, { recursive: true, force: true });
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );
});

function WorkbenchBridgeContractShapeCarrier(): Record<string, unknown> {
  const shape: WorkbenchBridgeContractShape = WorkbenchBridgeContract;
  return { ...shape };
}
