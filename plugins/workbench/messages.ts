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
  emptyWorkspaces: "No workspaces yet — create your first Bot below",
  workspaceName: "Workspace name",
  workspaceDir: "Workspace directory",
  workspaceId: "Workspace ID",
  botName: "Bot name",
  botId: "Bot ID",
  botModel: "Model (optional)",
  create: "Create",
  cancel: "Cancel",
  close: "Close",
  expand: "Expand",
  collapse: "Collapse",
  workspaceNameRequired: "Please enter a workspace name",
  workspaceDirRequired: "Please enter a workspace directory",
  workspaceDirAbsolute: "Workspace directory must be an absolute path (starting with / or ~/)",
  workspaceIdRequired: "Please enter a workspace ID",
  botNameRequired: "Please enter a Bot name",
  botIdRequired: "Please enter a Bot ID",
  workspaceIdInvalid: "Workspace ID must start with a lowercase letter or digit and contain only lowercase letters, digits, - and _",
  botIdInvalid: "Bot ID must start with a lowercase letter or digit and contain only lowercase letters, digits, - and _",
  initializeSession: "Click to initialize session",
  sessionInitFailed: "Could not initialize the Bot session: ",
  sessionNotBound: "The Bot session is still not bound",
  historyTitle: "History",
  memoryTitle: "Workbench memory",
  none: "(none)",
  bridgeHoldFailed: "Workbench UI bridge unavailable",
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
  emptyWorkspaces: "还没有工作区，点击下方创建第一个 Bot",
  workspaceName: "工作区名称",
  workspaceDir: "工作区目录",
  workspaceId: "工作区 ID",
  botName: "Bot 名称",
  botId: "Bot ID",
  botModel: "模型（可选）",
  create: "创建",
  cancel: "取消",
  close: "关闭",
  expand: "展开",
  collapse: "收起",
  workspaceNameRequired: "请填写工作区名称",
  workspaceDirRequired: "请填写工作区目录",
  workspaceDirAbsolute: "工作区目录需为绝对路径（以 / 或 ~/ 开头）",
  workspaceIdRequired: "请填写工作区 ID",
  botNameRequired: "请填写 Bot 名称",
  botIdRequired: "请填写 Bot ID",
  workspaceIdInvalid: "工作区 ID 需以小写字母或数字开头，仅含小写字母、数字、- 和 _",
  botIdInvalid: "Bot ID 需以小写字母或数字开头，仅含小写字母、数字、- 和 _",
  initializeSession: "点击初始化会话",
  sessionInitFailed: "初始化 Bot 会话失败：",
  sessionNotBound: "Bot 会话仍未绑定",
  historyTitle: "历史版本",
  memoryTitle: "工作台记忆",
  none: "（无）",
  bridgeHoldFailed: "工作台 UI 桥不可用",
};

export const messages = { en, zh } as const;

export type MessageKey = keyof typeof en;
export type MessageLocale = keyof typeof messages;

/**
 * The active UI locale: an explicit `"en"`/`"zh"` wins (deterministic
 * tests, host props); otherwise the page language
 * (`document.documentElement.lang`, which Pi Roam sets from its own
 * `Translations` locale) when set, else the browser language
 * (`navigator.language`) — `"zh"` when it starts with `zh`, `"en"` otherwise
 * (including no browser/navigator at all, and any non-Chinese
 * language). One source for every UI surface, so the section heading
 * (host `Translations`) and the body copy never mix locales.
 */
export function resolveWorkbenchLocale(explicit?: string | null | undefined): MessageLocale {
  if (explicit === "en" || explicit === "zh") return explicit;
  let language: string | undefined;
  // The page's declared language wins over the browser's: Pi Roam sets
  // `document.documentElement.lang` from its own Translations locale,
  // so body copy follows the page instead of the OS/browser setting.
  try {
    const doc = (globalThis as { document?: { documentElement?: { lang?: unknown } } }).document;
    if (typeof doc?.documentElement?.lang === "string" && doc.documentElement.lang.length > 0) {
      language = doc.documentElement.lang;
    }
  } catch {
    language = undefined;
  }
  if (typeof language !== "string" || language.length === 0) {
    try {
      language = typeof navigator !== "undefined" ? navigator.language : undefined;
    } catch {
      language = undefined;
    }
  }
  if (typeof language !== "string" || language.length === 0) {
    try {
      language = (globalThis as { navigator?: { language?: unknown } }).navigator?.language as string | undefined;
    } catch {
      language = undefined;
    }
  }
  return typeof language === "string" && language.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** The message catalog for a locale (explicit or browser-detected). */
export function workbenchMessagesForLocale(explicit?: string | null | undefined): (typeof messages)[MessageLocale] {
  return messages[resolveWorkbenchLocale(explicit)];
}
