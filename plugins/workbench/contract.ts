// The plugin's shared API shapes: data only, every facet imports this.
// One canonical record per registry row; `agentsMdPath` is the single
// AGENTS.md field (null = absent), never a parallel boolean.

/** A registered project workspace (M1), as stored. */
export interface WorkspaceRecord {
  workspaceId: string;
  name: string;
  /** Absolute, normalized project directory. */
  dir: string;
  defaultDevModel: string | null;
  defaultReviewModel: string | null;
  /** `<dir>/AGENTS.md` when a file exists there, else null. Path only: contents are never copied. */
  agentsMdPath: string | null;
}

/** A registered Bot (M2), as stored. */
export interface BotRecord {
  botId: string;
  name: string;
  role: string;
  workspaceId: string;
  mainModel: string | null;
  reflectModel: string | null;
  /** The Bot's long-lived Pi Roam session id, once bound. */
  sessionId: string | null;
}

export interface RegisterWorkspaceInput {
  workspaceId: string;
  name: string;
  dir: string;
  defaultDevModel?: string | null;
  defaultReviewModel?: string | null;
}

/** Partial patch: `undefined` leaves a field unchanged; `null` clears a model. */
export interface UpdateWorkspaceInput {
  name?: string;
  dir?: string;
  defaultDevModel?: string | null;
  defaultReviewModel?: string | null;
}

export interface RegisterBotInput {
  botId: string;
  name: string;
  role?: string;
  workspaceId: string;
  mainModel?: string | null;
  reflectModel?: string | null;
  sessionId?: string | null;
}

/** Partial patch: `undefined` leaves a field unchanged; rebinding `workspaceId`/`sessionId` is validated. */
export interface UpdateBotInput {
  name?: string;
  role?: string;
  workspaceId?: string;
  mainModel?: string | null;
  reflectModel?: string | null;
  sessionId?: string | null;
}
