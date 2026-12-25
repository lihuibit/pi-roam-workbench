// Host-facing structural types, kept local so this plugin type-checks
// and tests standalone (no Pi Roam or React package required). The shapes
// mirror Pi Roam 1.11.0: `defineFacet(setup)` answers `{ setup }`, and a
// Bot's session is a `SessionWorkspace` made through the host's
// `makeWorkspace` — encapsulated here behind `SessionHost` so the server
// can be driven by an injected fake in unit tests.
//
// PR-4 adds the worker-side adapters: the session agent that disables a
// Bot session's automatic compaction (`setCompaction({ enabled: false })`
// — the harness-written conversation configuration is never touched
// directly), the harness's durable conversation (`compact` / `reset`),
// tool registration, and the generation hooks the worker registers.

import type { HandoffInput, StewardDecision } from "../../packages/memory-core/src/index.ts";
import type { WorkbenchBridge } from "./contract.ts";

/** What a facet's setup may serve on its host (Pi Roam `FacetHost`, structural subset). */
export interface FacetHost {
  serve(type: unknown, factory: (...args: never[]) => unknown): void;
}

/** What a facet's setup may contribute to registries (Pi Roam `FacetSelf`, structural subset). */
export interface FacetSelf {
  contribute(registry: unknown, value: unknown): void;
}

/** A facet: the setup Pi Roam runs once per host (server per Pi, worker per session, web per tab). */
export interface Facet {
  readonly setup: (host: FacetHost, self: FacetSelf) => void;
}

/** Defines a facet from its setup, by filename convention (`server.ts`/`worker.ts`/`web.tsx`). */
export function defineFacet(setup: Facet["setup"]): Facet {
  return { setup };
}

/** Input for making one Bot session workspace on the host. */
export interface MakeWorkspaceInput {
  name: string;
  /** The Bot's main model, or null for the session defaults. */
  model: string | null;
  /** The bound workspace's directory. */
  location: string;
  /** A Bot session is never shared with rows from above. */
  shared: false;
}

/** Compaction settings handed to the session agent (structural subset). */
export interface CompactionSettings {
  enabled: boolean;
}

/**
 * The session agent for one Pi Roam session. `setCompaction` is the only
 * supported way to disable automatic compaction for a Bot session: the
 * `{ enabled: false }` setting outranks upper-level settings, and the
 * host harness re-applies per-session settings on its own, so a direct
 * write to the durable conversation would be overwritten.
 */
export interface SessionAgent {
  setCompaction(compaction: CompactionSettings): void | Promise<void>;
}

/** The host adapter over Pi Roam's `makeWorkspace(SessionWorkspace, …)` and session agents. */
export interface SessionHost {
  makeWorkspace(input: MakeWorkspaceInput): Promise<{ sessionId: string }>;
  /**
   * The agent for a bound session. Optional so minimal hosts (and PR-3
   * fakes) without agent access still work; when present, the server
   * disables automatic compaction on creation and on startup recovery.
   */
  sessionAgent?(sessionId: string): SessionAgent | undefined;
}

/**
 * A Bot session's durable conversation, reached inside the session's own
 * worker through the harness registry. `compact` writes an in-place
 * checkpoint; `reset` opens a new part with a handoff pack (the durable
 * transcript itself stays continuous). Neither is reachable from the
 * server facet.
 */
export interface DurableConversation {
  compact(instructions: string): Promise<void>;
  reset(handoff: string): Promise<void>;
}

/** The host's session harness registry: session id -> durable conversation. */
export interface SessionHarness {
  conversation(sessionId: string): DurableConversation;
}

/** One request message (structural subset of the durable generation hooks). */
export interface RequestMessage {
  role: string;
  content: string;
}

/** Input to `beforeRequest`: this request's messages only, never persisted. */
export interface BeforeRequestInput {
  messages: RequestMessage[];
}

/** Input to `beforeCompact`: optional caller instructions for the checkpoint. */
export interface BeforeCompactInput {
  instructions?: string | undefined;
}

/** Usage and steward signals delivered when a Bot run ends. */
export interface RunEndMetrics {
  /** Current context size in tokens. */
  contextTokens: number;
  /** Context size after an in-place compaction, when known. */
  tokensAfterCompaction?: number | null | undefined;
  /** Usable context budget U, or the model window/reserve it derives from. */
  usableTokens?: number | undefined;
  windowTokens?: number | undefined;
  reserveTokens?: number | undefined;
  hasActiveWork?: boolean | undefined;
  hasUnansweredQuestion?: boolean | undefined;
  hasOpenItems?: boolean | undefined;
  completed?: boolean | undefined;
  isStale?: boolean | undefined;
  now?: number | undefined;
}

/** The generation hooks a Bot worker registers with its harness. */
export interface WorkerHooks {
  beforeRequest(input: BeforeRequestInput): Promise<RequestMessage[]>;
  beforeCompact(input: BeforeCompactInput): Promise<string>;
  onRunEnd(metrics: RunEndMetrics): Promise<StewardDecision | null>;
}

/** A tool registration handed to the host's tool registry. */
export interface ToolRegistration {
  name: string;
  description: string;
  execute(input: Record<string, unknown>): Promise<unknown>;
}

/** The host's per-session tool registry. */
export interface ToolRegistry {
  register(tool: ToolRegistration): void;
}

/**
 * The worker facet host when Pi Roam supplies the PR-4 adapters. Every
 * field is optional: a bare PR-3 facet host carries none of them and the
 * worker facet stays a no-op skeleton.
 */
export interface WorkerFacetHost extends FacetHost {
  botId?: string | undefined;
  workspaceId?: string | undefined;
  sessionId?: string | undefined;
  bridge?: WorkbenchBridge | undefined;
  sessionHarness?: SessionHarness | undefined;
  tools?: ToolRegistry | undefined;
  contextTokens?: (() => number) | undefined;
  handoffInput?: (() => HandoffInput) | undefined;
  registerHooks?: ((hooks: WorkerHooks) => void) | undefined;
}
