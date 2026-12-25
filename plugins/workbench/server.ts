// The server facet (one per Pi): sole writer of the registries, and the
// place a Bot's long-lived session is created/bound through the host's
// `makeWorkspace` adapter (`SessionHost`, `shared: false`). Session
// creation is idempotent: an already-bound Bot never asks the host again.

import type { BotRecord } from "./contract.ts";
import { defineFacet, type SessionHost } from "./host.ts";
import { WorkbenchStore } from "./store.ts";

export interface WorkbenchServerOptions {
  /** Defaults to `~/.config/pi/workbench/` (see `WorkbenchStore`). */
  dataDir?: string;
  /** Host session creation; required only to create a not-yet-bound Bot session. */
  sessionHost?: SessionHost;
}

export class WorkbenchServer {
  readonly store: WorkbenchStore;
  private readonly sessionHost: SessionHost | undefined;
  private readonly pendingSessions = new Map<string, Promise<BotRecord>>();

  constructor(options: WorkbenchServerOptions = {}) {
    this.store = new WorkbenchStore(options.dataDir !== undefined ? { dataDir: options.dataDir } : {});
    this.sessionHost = options.sessionHost;
  }

  close(): void {
    this.store.close();
  }

  /**
   * The Bot's long-lived session, creating and binding it on first use.
   * A bound `sessionId` is returned as-is (no host call); concurrent
   * calls for one Bot share a single creation.
   */
  ensureBotSession(botId: string): Promise<BotRecord> {
    const bot = this.store.getBot(botId);
    if (!bot) return Promise.reject(new Error(`Unknown bot: ${botId}`));
    if (bot.sessionId !== null) return Promise.resolve(bot);
    const pending = this.pendingSessions.get(bot.botId);
    if (pending) return pending;
    const creation = this.createBotSession(bot).finally(() => {
      this.pendingSessions.delete(bot.botId);
    });
    this.pendingSessions.set(bot.botId, creation);
    return creation;
  }

  private async createBotSession(bot: BotRecord): Promise<BotRecord> {
    if (!this.sessionHost) {
      throw new Error(`No session host configured; cannot create a session for bot: ${bot.botId}`);
    }
    const workspace = this.store.getWorkspace(bot.workspaceId);
    if (!workspace) throw new Error(`Unknown workspace: ${bot.workspaceId}`);
    const made = await this.sessionHost.makeWorkspace({
      name: bot.name,
      model: bot.mainModel,
      location: workspace.dir,
      shared: false,
    });
    const sessionId: unknown = made?.sessionId;
    if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
      throw new Error(`Session host returned an invalid (empty) session id for bot: ${bot.botId}`);
    }
    return this.store.bindBotSessionId(bot.botId, sessionId);
  }
}

// PR-3 skeleton facet: serving the registry object as a Pi Roam local
// contract (so worker/web facets reach it through the host) lands with
// the PR-4/PR-5 wiring. The store above is already the sole writer.
export default defineFacet((_host, _self) => {});
