import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory, type Memory } from "../../../packages/memory-core/src/index.ts";
import type {
  Context,
  ConversationKey,
  DurableConversation,
  FacetSelf,
  Harness,
  MakeWorkspaceInput,
  Message,
  SessionAgent,
  SessionHost,
  SetCompactionInput,
  SettledTask,
  TaskId,
  ToolRegistration,
} from "../host.ts";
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

export interface FakeSessionHost {
  host: SessionHost;
  agents: Map<string, FakeSessionAgent>;
  makeWorkspaceCalls: MakeWorkspaceInput[];
  agentFor(sessionId: string): FakeSessionAgent;
}

export function createFakeSessionHost(
  respond?: (sessionId: string) => SessionAgent | undefined,
): FakeSessionHost {
  const agents = new Map<string, FakeSessionAgent>();
  const makeWorkspaceCalls: MakeWorkspaceInput[] = [];
  const agentFor = (sessionId: string): FakeSessionAgent => {
    let agent = agents.get(sessionId);
    if (!agent) {
      agent = new FakeSessionAgent();
      agents.set(sessionId, agent);
    }
    return agent;
  };
  return {
    agents,
    makeWorkspaceCalls,
    agentFor,
    host: {
      async makeWorkspace(input: MakeWorkspaceInput): Promise<{ sessionId: string }> {
        makeWorkspaceCalls.push(input);
        return { sessionId: `sess-${makeWorkspaceCalls.length}` };
      },
      sessionAgent(sessionId: string): SessionAgent | undefined {
        return respond ? respond(sessionId) : agentFor(sessionId);
      },
      primaryConversationKey(sessionId: string): ConversationKey {
        return `primary-of-${sessionId}`;
      },
    },
  };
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

  async compact(instructions: string | undefined, context: Context): Promise<TaskId> {
    this.compactCalls.push({ instructions, context });
    this.taskCounter += 1;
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

/** A registry-token world for facet wiring: contributions are readable back via `registry(token).value`. */
export class FakeFacetSelf implements FacetSelf {
  readonly contributions: Array<{ registry: unknown; value: unknown }> = [];
  private readonly values = new Map<unknown, unknown>();

  registry<T>(token: unknown): { value: T | undefined } {
    return { value: this.values.get(token) as T | undefined };
  }

  contribute(registry: unknown, value: unknown): void {
    this.contributions.push({ registry, value });
    this.values.set(registry, value);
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
