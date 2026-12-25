import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory, type Memory } from "../../../packages/memory-core/src/index.ts";
import type {
  CompactionSettings,
  DurableConversation,
  MakeWorkspaceInput,
  RequestMessage,
  SessionAgent,
  SessionHost,
  ToolRegistration,
  ToolRegistry,
  WorkerHooks,
} from "../host.ts";
import { WorkbenchServer } from "../server.ts";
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

// -- PR-4 fakes ---------------------------------------------------------------

/** Records every `setCompaction` call for assertions. */
export class FakeSessionAgent implements SessionAgent {
  readonly calls: CompactionSettings[] = [];

  async setCompaction(compaction: CompactionSettings): Promise<void> {
    this.calls.push({ ...compaction });
  }
}

export interface FakeSessionHost {
  host: SessionHost;
  agents: Map<string, FakeSessionAgent>;
  makeWorkspaceCalls: MakeWorkspaceInput[];
  agentFor(sessionId: string): FakeSessionAgent;
}

export function createFakeSessionHost(): FakeSessionHost {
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
      sessionAgent(sessionId: string): SessionAgent {
        return agentFor(sessionId);
      },
    },
  };
}

/** Records registered tools and executes them by name. */
export class FakeToolRegistry implements ToolRegistry {
  readonly registrations: ToolRegistration[] = [];

  register(tool: ToolRegistration): void {
    this.registrations.push(tool);
  }

  names(): string[] {
    return this.registrations.map((tool) => tool.name);
  }

  async execute(name: string, input: Record<string, unknown>): Promise<unknown> {
    const tool = this.registrations.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    return tool.execute(input);
  }
}

/**
 * A durable conversation fake: `transcript` is the continuous durable
 * record (compact/reset never rewrite history; reset appends the
 * handoff and opens a fresh active context), `active` is what the next
 * request is built from.
 */
export class FakeConversation implements DurableConversation {
  transcript: RequestMessage[];
  active: RequestMessage[];
  readonly compactCalls: string[] = [];
  readonly resetCalls: string[] = [];
  hooks: WorkerHooks | null = null;

  constructor(messages: RequestMessage[]) {
    this.transcript = messages.map((message) => ({ ...message }));
    this.active = messages.map((message) => ({ ...message }));
  }

  async compact(instructions: string): Promise<void> {
    this.compactCalls.push(instructions);
  }

  async reset(handoff: string): Promise<void> {
    this.resetCalls.push(handoff);
    const message: RequestMessage = { role: "user", content: handoff };
    this.transcript.push(message);
    this.active = [message];
  }

  /** The outgoing request: hook-rewritten when hooks are set, else the active messages. */
  async nextRequest(): Promise<RequestMessage[]> {
    if (!this.hooks) return this.active.map((message) => ({ ...message }));
    return this.hooks.beforeRequest({ messages: this.active });
  }
}

export interface TempWorkbench {
  server: WorkbenchServer;
  fakeHost: FakeSessionHost;
  dataDir: string;
  projectDir: string;
  cleanup: () => void;
}

export function createTempWorkbench(): TempWorkbench {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-server-"));
  const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-proj-"));
  const fakeHost = createFakeSessionHost();
  const server = new WorkbenchServer({ dataDir, sessionHost: fakeHost.host });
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
