import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openMemory, type Memory } from "../../../packages/memory-core/src/index.ts";
import type {
  Context,
  ContractReference,
  ConversationKey,
  DurableConversation,
  FacetHost,
  Harness,
  PartSelf,
  MakeWorkspaceInput,
  Message,
  SessionAgent,
  SessionControl,
  SessionControlAnswerInput,
  SessionControlAnswerResult,
  SessionControlAuthor,
  SessionControlSendInput,
  SessionControlStopInput,
  SessionHost,
  SetCompactionInput,
  SettledTask,
  TaskId,
  ToolRegistration,
} from "../host.ts";
import { isDeclaredContract } from "../host.ts";
import { WorkbenchServer, type WorkbenchServerOptions } from "../server.ts";
import type { BotWorker } from "../worker.ts";
import { WorkbenchStore } from "../store.ts";

export interface TempStore {
  store: WorkbenchStore;
  /** The store's data directory (registry + three layers). */
  dataDir: string;
  /** A fresh project directory outside the data directory. */
  projectDir: string;
  cleanup: () => void;
}

export function createTempStore(): TempStore {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-data-"));
  const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-project-"));
  const store = new WorkbenchStore({ dataDir });
  return {
    store,
    dataDir,
    projectDir,
    cleanup: () => {
      try {
        store.close();
      } catch {
        // already closed
      }
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    },
  };
}

export function reopenStore(dataDir: string): WorkbenchStore {
  return new WorkbenchStore({ dataDir });
}

// -- PR-4 QA fakes --------------------------------------------------------------

/** Records every `setCompaction` input for assertions. */
export class FakeSessionAgent implements SessionAgent {
  readonly calls: SetCompactionInput[] = [];

  async setCompaction(input: SetCompactionInput): Promise<void> {
    this.calls.push({ conversation: input.conversation, compaction: input.compaction ? { ...input.compaction } : null });
  }
}

/**
 * A `SessionControl` fake modelling the real contract's idempotency:
 * sends are deduped by author + `requestId` (retries are placed once,
 * `sendCalls` counts attempts, `inputs` counts logical placements).
 * Tests script `answer` via `setAnswer*`; `sendError`/`answerError`
 * make the next calls throw (crash/delivery-failure simulation).
 */
export class FakeSessionControl implements SessionControl {
  readonly sendCalls: SessionControlSendInput[] = [];
  readonly inputs: SessionControlSendInput[] = [];
  readonly answerCalls: Array<SessionControlAnswerInput | undefined> = [];
  readonly stopCalls: Array<SessionControlStopInput | undefined> = [];
  sendError: Error | null = null;
  answerError: Error | null = null;
  answerValue: SessionControlAnswerResult = { state: "working", answers: [] };
  private readonly seen = new Set<string>();
  readonly sessionId: string;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  /** Script an idle final answer authored by the last placed input (the real `answer()` author rule). */
  setAnswerText(text: string, at = Date.now()): void {
    const author: SessionControlAuthor =
      this.inputs[this.inputs.length - 1]?.author ?? { kind: "plugin", plugin: "lihui.workbench", name: "Workbench" };
    this.answerValue = { state: "idle", answers: [{ text, at, author }] };
  }

  setAnswerResult(result: SessionControlAnswerResult): void {
    this.answerValue = result;
  }

  async send(input: SessionControlSendInput): Promise<null> {
    this.sendCalls.push(input);
    if (this.sendError) throw this.sendError;
    const authorKey =
      input.author.kind === "plugin"
        ? `plugin:${input.author.plugin}`
        : input.author.kind === "agent"
          ? `agent:${input.author.session}`
          : input.author.kind === "person"
            ? `person:${input.author.person}`
            : `conversation:${input.author.conversation}`;
    const key = `${authorKey}:${input.conversation ?? "main"}:${input.requestId}`;
    if (!this.seen.has(key)) {
      this.seen.add(key);
      this.inputs.push(input);
    }
    return null;
  }

  async answer(input?: SessionControlAnswerInput): Promise<SessionControlAnswerResult> {
    this.answerCalls.push(input);
    if (this.answerError) throw this.answerError;
    return this.answerValue;
  }

  async stop(input?: SessionControlStopInput): Promise<{ stopped: boolean }> {
    this.stopCalls.push(input);
    const wasWorking = this.answerValue.state === "working" || this.answerValue.run === "busy";
    if (this.answerValue.state === "working") {
      this.answerValue = { ...this.answerValue, state: "idle", run: "stopped" };
    }
    return { stopped: wasWorking };
  }

  /** Logical inputs placed with this requestId (0 or 1 under dedupe). */
  inputsWithRequestId(requestId: string): SessionControlSendInput[] {
    return this.inputs.filter((input) => input.requestId === requestId);
  }
}

export interface FakeSessionHost {
  host: SessionHost;
  agents: Map<string, FakeSessionAgent>;
  controls: Map<string, FakeSessionControl>;
  makeWorkspaceCalls: MakeWorkspaceInput[];
  /** Session ids passed to `wakeSession` (QA Round 2 wake path). */
  wakeCalls: string[];
  /**
   * Scripted `sessionModelInfo` answers by session id (PR #14 §1):
   * the session's currently selected model choice + optional real
   * `contextWindow`. Absent entry = host cannot tell (`undefined`).
   */
  modelInfoBySession: Map<string, { choice: import("../host.ts").SessionModelChoice | null; contextWindow?: number | null | undefined } | undefined>;
  /** Session ids passed to `archiveSession` (PR #14 §1.4 one-shot cleanup). */
  archivedSessions: string[];
  /** Sessions created by `makeWorkspace`, by their exact workspace name. */
  sessionsByName: Map<string, string>;
  /** When set, `makeWorkspace` records the call then throws it (crash-before-create simulation). */
  makeWorkspaceError: Error | null;
  agentFor(sessionId: string): FakeSessionAgent;
  controlFor(sessionId: string): FakeSessionControl;
}

export function createFakeSessionHost(
  respond?: (sessionId: string) => SessionAgent | undefined,
): FakeSessionHost {
  const agents = new Map<string, FakeSessionAgent>();
  const controls = new Map<string, FakeSessionControl>();
  const makeWorkspaceCalls: MakeWorkspaceInput[] = [];
  const agentFor = (sessionId: string): FakeSessionAgent => {
    let agent = agents.get(sessionId);
    if (!agent) {
      agent = new FakeSessionAgent();
      agents.set(sessionId, agent);
    }
    return agent;
  };
  const controlFor = (sessionId: string): FakeSessionControl => {
    let control = controls.get(sessionId);
    if (!control) {
      control = new FakeSessionControl(sessionId);
      controls.set(sessionId, control);
    }
    return control;
  };
  const sessionsByName = new Map<string, string>();
  const wakeCalls: string[] = [];
  const modelInfoBySession: FakeSessionHost["modelInfoBySession"] = new Map();
  const archivedSessions: string[] = [];
  const fake: FakeSessionHost = {
    agents,
    controls,
    makeWorkspaceCalls,
    wakeCalls,
    modelInfoBySession,
    archivedSessions,
    sessionsByName,
    makeWorkspaceError: null,
    agentFor,
    controlFor,
    host: {
      async makeWorkspace(input: MakeWorkspaceInput): Promise<{ sessionId: string }> {
        makeWorkspaceCalls.push(input);
        if (fake.makeWorkspaceError) throw fake.makeWorkspaceError;
        const sessionId = `sess-${makeWorkspaceCalls.length}`;
        sessionsByName.set(input.name, sessionId);
        return { sessionId };
      },
      findSessionByName(name: string): string | undefined {
        return sessionsByName.get(name);
      },
      sessionControl(sessionId: string): SessionControl {
        return controlFor(sessionId);
      },
      sessionAgent(sessionId: string): SessionAgent | undefined {
        return respond ? respond(sessionId) : agentFor(sessionId);
      },
      primaryConversationKey(sessionId: string): ConversationKey {
        return `primary-of-${sessionId}`;
      },
      wakeSession(sessionId: string): void {
        wakeCalls.push(sessionId);
      },
      async sessionModelInfo(sessionId: string) {
        return modelInfoBySession.get(sessionId);
      },
      async archiveSession(sessionId: string): Promise<void> {
        archivedSessions.push(sessionId);
      },
    },
  };
  return fake;
}

/**
 * A durable conversation fake: `transcript` is the continuous durable
 * record (compact/reset never rewrite history; reset appends the
 * handoff and opens a fresh active context), `active` is what the next
 * request is built from. `compact` returns a task id settled through
 * the fake harness's `waitForTask`.
 */
export class FakeConversation implements DurableConversation {
  readonly id: string;
  transcript: Message[];
  active: Message[];
  readonly compactCalls: Array<{ instructions: string | undefined; context: Context }> = [];
  readonly resetCalls: Array<{ handoff: string | undefined; context: Context }> = [];
  private taskCounter = 0;

  constructor(id: string, messages: Message[]) {
    this.id = id;
    this.transcript = messages.map((message) => ({ ...message }));
    this.active = messages.map((message) => ({ ...message }));
  }

  /** Optional probe run inside `compact()` (e.g. capturing `beforeCompact` mid-flight). */
  compactHook: ((instructions: string | undefined) => Promise<void>) | undefined;

  async compact(instructions: string | undefined, context: Context): Promise<TaskId> {
    this.compactCalls.push({ instructions, context });
    this.taskCounter += 1;
    await this.compactHook?.(instructions);
    return `task-${this.taskCounter}`;
  }

  async reset(handoff: string | undefined, context: Context): Promise<void> {
    this.resetCalls.push({ handoff, context });
    const message: Message = { role: "user", content: handoff ?? "", timestamp: 0 };
    this.transcript.push(message);
    this.active = [message];
  }

  async context(): Promise<{ messages: readonly Message[] }> {
    return { messages: this.active };
  }
}

/** The harness fake: hands out one conversation and settles compaction tasks immediately. */
export class FakeHarness implements Harness {
  readonly conversationId: string;
  readonly conversationFake: FakeConversation;
  readonly waitForTaskCalls: Array<{ taskId: TaskId; context: Context }> = [];
  /** Terminal status `waitForTask` settles with; tests flip to "failed"/"aborted" for MF5. */
  settledStatus = "completed";

  constructor(conversation: FakeConversation) {
    this.conversationFake = conversation;
    this.conversationId = conversation.id;
  }

  async conversation(id: string): Promise<DurableConversation | undefined> {
    return id === this.conversationId ? this.conversationFake : undefined;
  }

  async root(): Promise<DurableConversation> {
    return this.conversationFake;
  }

  async waitForTask(taskId: TaskId, context: Context): Promise<SettledTask> {
    this.waitForTaskCalls.push({ taskId, context });
    return { state: { status: this.settledStatus } };
  }
}

/** A facet host fake: captures served factories by type token for the test to activate. */
export class FakeFacetHost implements FacetHost {
  readonly served = new Map<unknown, (...args: any[]) => unknown>();

  serve(type: unknown, factory: (...args: any[]) => unknown): void {
    // Mirror real chord: hand-built contract literals are refused.
    // Declared contracts are marked locally (fallback declarations) or
    // carry a chord fingerprint (real peer declarations).
    if (type !== null && typeof type === "object") {
      const candidate = type as { kind?: unknown; fingerprint?: unknown };
      if (
        (candidate.kind === "remote" || candidate.kind === "local" || candidate.kind === "registry") &&
        !isDeclaredContract(type) &&
        typeof candidate.fingerprint !== "string"
      ) {
        throw new Error("not a declared contract (spread and hand-built copies are refused)");
      }
    }
    this.served.set(type, factory);
  }

  factoryFor(type: unknown): (...args: any[]) => unknown {
    const factory = this.served.get(type);
    if (!factory) throw new Error("No factory served for the requested type");
    return factory;
  }
}

type ContractImplementation = Record<string, (args: any, context: any) => Promise<unknown>>;

/**
 * A part/object self fake (real chord `Self`/`StoreSelf` subset):
 * registry values by token, contract references dispatching to
 * implementations registered by contract name, and recorded
 * contributions. It also satisfies the facet-setup `FacetSelf`
 * (contribute-only) structurally.
 */
interface FakeRegistryHandle {
  readonly value: unknown;
  readonly listeners: Set<(call: { readonly value: unknown }, ctx: object) => void | Promise<void>>;
}

export class FakeFacetSelf implements PartSelf {
  readonly contributions: Array<{ registry: unknown; value: unknown }> = [];
  /** Contract implementations by contract name (the cross-process boundary in tests). */
  readonly contractImplementations = new Map<string, ContractImplementation>();
  private readonly values = new Map<unknown, unknown>();
  private readonly handles = new Map<unknown, FakeRegistryHandle>();
  private readonly liveHandlers: Array<
    (ctx: { readonly abortSignal?: AbortSignal | undefined }) => void | Promise<void>
  > = [];
  private liveController: AbortController | undefined;
  private liveStarted = false;

  registry<T>(token: unknown): { value: T | undefined } {
    let handle = this.handles.get(token);
    if (!handle) {
      const self = this;
      handle = {
        listeners: new Set(),
        get value(): unknown {
          return self.values.get(token);
        },
      };
      this.handles.set(token, handle);
    }
    return handle as { value: T | undefined };
  }

  /** Set a registry value and notify `on(...)` listeners (once live). */
  setRegistryValue(token: unknown, value: unknown): void {
    this.values.set(token, value);
    this.notify(token);
  }

  private notify(token: unknown): void {
    if (!this.liveStarted) return;
    const handle = this.handles.get(token);
    if (!handle) return;
    for (const listener of handle.listeners) {
      void Promise.resolve(listener({ value: handle.value }, {})).catch(() => undefined);
    }
  }

  /** Routine over a registry handle (QA Round 5): fires at goLive with the current value, then per change while live. */
  on(
    source: unknown,
    fn: (call: { readonly value: unknown }, ctx: object) => void | Promise<void>,
  ): void {
    for (const handle of this.handles.values()) {
      if ((handle as unknown) === source) {
        handle.listeners.add(fn);
        if (this.liveStarted) {
          void Promise.resolve(fn({ value: handle.value }, {})).catch(() => undefined);
        }
        return;
      }
    }
    throw new Error("FakeFacetSelf.on: source is not a registry handle from this self");
  }

  onLive(
    fn: (ctx: { readonly abortSignal?: AbortSignal | undefined }) => void | Promise<void>,
  ): void {
    this.liveHandlers.push(fn);
    if (this.liveStarted && this.liveController) {
      void Promise.resolve(fn({ abortSignal: this.liveController.signal })).catch(() => undefined);
    }
  }

  /** Test driver: mark live — fire pending `on` initials, then `onLive` handlers. */
  goLive(): void {
    if (this.liveStarted) return;
    this.liveStarted = true;
    this.liveController = new AbortController();
    for (const handle of this.handles.values()) {
      for (const listener of handle.listeners) {
        void Promise.resolve(listener({ value: handle.value }, {})).catch(() => undefined);
      }
    }
    const ctx = { abortSignal: this.liveController.signal };
    for (const handler of this.liveHandlers) {
      void Promise.resolve(handler(ctx)).catch(() => undefined);
    }
  }

  /** Test driver: abort the live ctx (owner end). */
  abortLive(): void {
    this.liveStarted = false;
    this.liveController?.abort();
    this.liveController = undefined;
  }

  get(type: unknown): ContractReference {
    const name = (type as { name?: unknown })?.name;
    const implementation = typeof name === "string" ? this.contractImplementations.get(name) : undefined;
    if (!implementation) throw new Error(`No contract implementation registered for: ${String(name)}`);
    return new Proxy({} as ContractReference, {
      get: (_target, property: string | symbol) => {
        const method = implementation[String(property)];
        if (!method) throw new Error(`Contract has no method: ${String(property)}`);
        return (args: unknown, context: unknown) => method(args, context);
      },
    });
  }

  contribute(registry: unknown, value: unknown): void {
    this.contributions.push({ registry, value });
    this.values.set(registry, value);
    this.notify(registry);
  }
}

/** Finds a tool in a worker's extension by name. */
export function extensionTool(worker: BotWorker, name: string): ToolRegistration {
  const tool = worker.extension().tools?.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Tool not in extension: ${name}`);
  return tool;
}

/** Executes an extension tool the way the harness would, returning its structured output. */
export async function callTool(
  worker: BotWorker,
  name: string,
  args: Record<string, unknown>,
  conversationId: string,
): Promise<unknown> {
  const tool = extensionTool(worker, name);
  const result = await tool.execute(args, { conversationId }, {});
  return result.structuredOutput;
}

export interface TempWorkbench {
  server: WorkbenchServer;
  fakeHost: FakeSessionHost;
  dataDir: string;
  projectDir: string;
  cleanup: () => void;
}

export function createTempWorkbench(
  serverOptions: Omit<WorkbenchServerOptions, "dataDir" | "sessionHost"> = {},
): TempWorkbench {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-server-"));
  const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-proj-"));
  const fakeHost = createFakeSessionHost();
  const server = new WorkbenchServer({ dataDir, sessionHost: fakeHost.host, ...serverOptions });
  server.store.registerWorkspace({ workspaceId: "ws-a", name: "A", dir: projectDir });
  return {
    server,
    fakeHost,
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

/** Write one file inside a Bot's private layer (`bots/<botId>/…`). */
export function writeBotFile(dataDir: string, botId: string, file: string, content: string): void {
  const dir = join(dataDir, "bots", botId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), content, "utf8");
}

/**
 * A directly-opened memory for seeding fixtures (events, episodes,
 * cognition) on the same root the server serves. Test-only: production
 * workers go through the bridge and never open the database.
 */
export function openSeedMemory(dataDir: string, botId: string, workspaceId: string): Memory {
  return openMemory({ botId, workspaceId, root: dataDir });
}

// ---------------------------------------------------------------------------
// Real-peer locators (peer-only tests): find the installed
// `@earendil-works/pi-roam` package root and its sibling chord install by
// walking up from the resolved `/v1` entry, the same way test processes
// locate the host packages. Returns null when the peer is absent.
// ---------------------------------------------------------------------------

export interface LocatedPeer {
  /** The pi-roam package root (its package.json directory, realpath). */
  piRoot: string;
  /** The chord package root beside it, when found. */
  chordRoot: string | null;
  /** chord `dist/index.js` as a file URL. */
  chordIndexUrl: string | null;
  /** chord `dist/node/plugins/index.js` as a file URL. */
  chordPluginsUrl: string | null;
}

export function locatePeer(): LocatedPeer | null {
  try {
    const specifier = "@earendil-works/pi-roam/v1";
    const resolved = import.meta.resolve(specifier);
    const entry = realpathSync(fileURLToPath(resolved));
    let dir = dirname(entry);
    let piRoot: string | null = null;
    for (let depth = 0; depth < 10 && piRoot === null; depth++) {
      const pkg = join(dir, "package.json");
      if (existsSync(pkg)) {
        try {
          const parsed = JSON.parse(readFileSync(pkg, "utf8")) as { name?: unknown };
          if (parsed.name === "@earendil-works/pi-roam") piRoot = dir;
        } catch {
          // keep walking
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (piRoot === null) return null;
    const chordRoot = join(dirname(piRoot), "chord");
    const chordIndex = join(chordRoot, "dist", "index.js");
    const chordPlugins = join(chordRoot, "dist", "node", "plugins", "index.js");
    return {
      piRoot,
      chordRoot: existsSync(chordIndex) ? chordRoot : null,
      chordIndexUrl: existsSync(chordIndex) ? pathToFileURL(chordIndex).href : null,
      chordPluginsUrl: existsSync(chordPlugins) ? pathToFileURL(chordPlugins).href : null,
    };
  } catch {
    return null;
  }
}
