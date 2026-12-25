// The texts people read. PR-3 ships only the shell's own strings;
// PR-4 adds the memory tool descriptions the worker registers; PR-6
// grows this catalog with the workbench UI (English + Chinese: the
// command palette and panel headings ship in both, the Chinese
// strings are the ones the UI requirements name verbatim).

const en = {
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
  workbenchSection: "Workbench",
  newWorkspaceBot: "New workspace / Bot",
  editConventions: "Edit conventions",
  rollover: "Start new segment",
  rolloverButton: "Start new segment",
  conventionsTitle: "Conventions — only you can edit these",
  cognitionTitle: "Cognition",
  pendingChecksTitle: "Pending checks",
  rollback: "Roll back",
  save: "Save",
  part: "Part",
  epoch: "Epoch",
  contextUsage: "Context",
  contextUnknown: "context unknown",
  noHistory: "No earlier versions yet.",
  pendingRolloverNote: "New segment queued — it runs at the next turn boundary.",
  noBotSession: "No session yet",
} as const;

const zh: Record<keyof typeof en, string> = {
  title: "工作台",
  workspaces: "工作区",
  bots: "Bot",
  memorySearch: "检索此 Bot 可见的记忆：全文事件与片段摘要，限定其绑定工作区。",
  memoryRead: "按事件编号或会话编号读取此 Bot 可见记忆中的事件窗口。",
  memoryEpisodes: "列出此 Bot 可见的片段摘要（对话段与执行运行），最新在前。",
  memoryQuery: "对一条只读 SELECT 查询此 Bot 可见的记忆事件/片段（最多 50 行）。",
  memoryBookmark: "通过服务端（唯一写入方）向此 Bot 的记忆追加一条书签笔记。",
  delegateToAgent:
    "向工作区中的执行 Agent 会话派活（角色 dev/review/research）：先落盘，再由服务端建会话并恰好投递一次，返回委派编号与事件锚点。",
  checkDelegation:
    "按编号查询此 Bot 的一次委派（状态、工作区、执行会话、锚点、简要结论），或在未给编号时列出最近委派。",
  cancelDelegation:
    "取消此 Bot 进行中的一次委派：停止执行会话，并把委派锁定为 cancelled，此后不能再完成或回传。",
  workbenchSection: "工作台",
  newWorkspaceBot: "新建工作区 / 新建 Bot",
  editConventions: "编辑约定",
  rollover: "换新段",
  rolloverButton: "换新段",
  conventionsTitle: "约定 — 只能由你编辑",
  cognitionTitle: "认知",
  pendingChecksTitle: "待确认疑点",
  rollback: "回滚",
  save: "保存",
  part: "段",
  epoch: "epoch",
  contextUsage: "上下文",
  contextUnknown: "上下文未知",
  noHistory: "暂无历史版本。",
  pendingRolloverNote: "换新段已排队，将在下一回合边界执行。",
  noBotSession: "尚未建会话",
};

export const messages = { en, zh } as const;

export type MessageKey = keyof typeof en;
export type MessageLocale = keyof typeof messages;
