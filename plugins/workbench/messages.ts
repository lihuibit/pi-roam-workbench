// The texts people read. PR-3 ships only the shell's own strings;
// PR-4 adds the memory tool descriptions the worker registers; PR-6
// grows this catalog with the workbench UI.

export const messages = {
  en: {
    title: "Workbench",
    workspaces: "Workspaces",
    bots: "Bots",
    memorySearch:
      "Search this Bot's visible memory: full-text events and episode summaries, scoped to its bound workspace.",
    memoryRead:
      "Read an event window from this Bot's visible memory by event id or session id.",
    memoryEpisodes:
      "List episode summaries (chat segments and agent runs) visible to this Bot, newest first.",
    memoryQuery:
      "Run one read-only SELECT over this Bot's visible memory events/episodes (max 50 rows).",
    memoryBookmark:
      "Append a bookmark note to this Bot's memory, through the server (the sole writer).",
    delegateToAgent:
      "Dispatch a brief to an execution Agent session in a workspace (role dev/review/research). Durable first, then the server creates the session and sends the brief exactly once; returns the delegation id and event anchors.",
    checkDelegation:
      "Check one of this Bot's delegations by id (status, workspace, execution session, anchors, concise summary), or list recent delegations when no id is given.",
    cancelDelegation:
      "Cancel one of this Bot's in-flight delegations: stops the execution session and locks the delegation as cancelled so it can never complete or deliver afterwards.",
  },
} as const;

export type MessageKey = keyof (typeof messages)["en"];
