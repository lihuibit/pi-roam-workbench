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
    "Dispatch a brief to an execution Agent session in a workspace (role dev/review/research; optional name for a short human-readable label, optional model, optional workspaceId). Durable first, then the server creates the session and sends the brief exactly once; returns the delegation id and event anchors. Whether and when to delegate is decided by the user's request, this Bot's profile/workflow, and the conventions.",
  checkDelegation:
    "Check one of this Bot's delegations by id (status, workspace, execution session, anchors, concise summary), or list recent delegations when no id is given (archived ones only with includeArchived).",
  cancelDelegation:
    "Cancel one of this Bot's in-flight delegations: stops the execution session and locks the delegation as cancelled so it can never complete or deliver afterwards.",
  archiveDelegation:
    "Archive one of this Bot's finished delegations (done/failed/stopped/cancelled). Archived history stays readable; whether to archive is decided by the user's request, this Bot's profile/workflow, and the conventions.",
  updateBotProfile:
    "Update this Bot's own name and/or profile (who this Bot is and what it is responsible for). This never changes conventions, which only the user can edit.",
  botProfile: "Profile",
  botProfileHint: "Who this Bot is and what it is responsible for — this Bot's own identity only.",
  saveProfile: "Save profile",
  profileUpdated: "Profile updated",
  convLayerGlobal: "Global",
  convLayerWorkspace: "Workspace",
  convLayerBot: "This Bot",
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
  // -- Standalone Workbench app (PR #10) --
  appHome: "Home",
  appConnected: "Connected",
  appSearchCommands: "Search commands, bots, workspaces…",
  botsStewards: "BOTS · STEWARDS",
  workspacesSection: "WORKSPACES",
  searchBotsWorkspaces: "Search bots or workspaces…",
  showBotSessions: "Show Bot sessions",
  newWorkspace: "New Workspace",
  newBot: "New Bot",
  agentSession: "Agent Session",
  stewardBot: "Steward Bot",
  executionWorker: "Execution Worker",
  chatMode: "Chat",
  terminalMode: "Terminal",
  filesMode: "Files",
  tasksTab: "Tasks",
  memoryTab: "Memory",
  sessionTab: "Session",
  backTo: "Back to",
  newAgentSession: "New Agent Session",
  newSessionTitle: "New session",
  sessionTitleLabel: "Session title",
  sessionTitleOptional: "(optional)",
  sessionTitleHint: "Leave empty to name it automatically",
  createAndOpen: "Create & open",
  agentSessionDesc:
    "Create an Agent Session in this workspace's project folder and interact with the AI directly.",
  sessionInfo: "Session Info",
  sessionDetails: "Details",
  sessionKind: "Session type",
  boundWorkspace: "Workspace",
  localFolder: "Local folder",
  createdAt: "Created",
  quickActions: "Quick actions",
  handOffToBot: "Hand off to Bot",
  newSessionAction: "New Session",
  archiveSession: "Archive Session",
  archiveConfirmQuestion: "Archive this session?",
  archiveDelegationConfirmQuestion: "Archive this sub-agent?",
  archivedDelegations: "Archived",
  delegationArchived: "Sub-agent archived",
  archive: "Archive",
  agentSessionNote: "Independent Workspace Agent Session · Direct interaction in this project folder",
  noBotForHandoff: "This workspace has no steward Bot yet — create a Bot linked to it first",
  handedOffTo: "Handed off to",
  wsModalDesc:
    "A workspace is a project bound to a local folder. After creating one you can start sessions right away, no Bot needed.",
  botModalDesc:
    "A Bot is a steward layered on top of workspaces; link it to an existing workspace or create a new one.",
  botWsLabel: "Linked workspace",
  linkExistingWs: "Link existing workspace",
  linkExistingWsDesc: "Reuse an existing project folder",
  linkNewWs: "Also create a workspace",
  linkNewWsDesc: "Bind a new local folder",
  pickWorkspace: "Select workspace",
  workspaceDirHint: "Absolute path on this machine",
  errAbsolutePath: "Enter an absolute path starting with /",
  errDuplicateBot: "A Bot with this name already exists",
  errDuplicateWorkspace: "A workspace with this name already exists",
  createdWorkspace: "Created workspace",
  createdBot: "Created",
  createdSession: "Created Agent Session",
  archivedSession: "Archived session",
  sessionDefaultPrefix: "Session",
  noMatches: "No matches",
  noSessionsHint: "No sessions yet — use + to start one",
  noWorkspacesYet: "No workspaces yet",
  noBotsYet: "No Bots yet",
  selectSessionHint: "Select a Bot, a Worker, or an Agent Session to begin",
  nativeViewUnavailable:
    "The native view is not available here — open this session in Coding for the full workspace",
  loading: "Loading…",
  palettePlaceholder: "Type a command or search…",
  paletteNavigate: "Navigate",
  paletteRun: "Run",
  paletteClose: "Close",
  paletteCommandsGroup: "Commands",
  paletteBotsGroup: "Switch Bot",
  paletteWsGroup: "Workspaces",
  paletteSessionsGroup: "Workspace sessions",
  cmdNewWorkspace: "New workspace",
  cmdNewBot: "New Bot",
  cmdToggleBotSessions: "Toggle Bot sessions in Workspaces",
  cmdNewAgentSession: "New Agent Session in current workspace",
  cmdToggleTheme: "Toggle light / dark theme",
  cmdToggleInspector: "Show / hide right panel",
  cmdOpenTasks: "Open Tasks panel",
  cmdOpenMemory: "Open Memory panel",
  cmdOpenSession: "Open Session panel",
  inspectorToggle: "Inspector",
  themeToggle: "Theme",
  switchLanguage: "Switch language 中 / EN",
  tasksCreating: "Pending",
  tasksRunning: "In progress",
  tasksDone: "Done",
  tasksOther: "Failed / cancelled",
  viewTakeOver: "View / Take over",
  statusRunning: "Running",
  statusWaiting: "Needs you",
  statusIdle: "Idle",
  statusDone: "Done",
  statusCancelled: "Cancelled",
  statusFailed: "Failed",
  statusStopped: "Stopped",
  statusCreating: "Creating",
  botsCountUnit: "Bots",
  botsCountOne: "Bot",
  memorySubConventions: "Conventions",
  memorySubHistory: "History / Diff",
  unsavedChanges: "Unsaved changes",
  savedState: "Saved",
  charsUnit: "chars",
  currentVersion: "Current",
  rollbackToVersion: "Roll back to this version",
  rolledBackMsg: "Rolled back",
  rollbackNote: "Rollback archives the current cognition and restores the selected version, effective on the next turn",
  currentSegment: "Current segment",
  compactionThreshold: "Compaction threshold",
  autoCompaction: "Auto compaction",
  autoOff: "Off",
  pendingRolloverHint: "New segment queued — it runs at the next turn boundary.",
  stewardManaged: "Steward managed · auto compaction off",
  stewardManagedLabel: "Session steward",
  stewardOn: "On (auto compaction off)",
  lastRollover: "Last rollover",
  rolloverReasonManual: "Manual rollover",
  rolloverReasonIdleBoundary: "Idle boundary",
  rolloverReasonStale: "Stale segment",
  rolloverReasonOverflow: "Context overflow",
  rolloverReasonModelSwitch: "Model switch",
  pendingCompactionNote: "Compaction queued",
  pendingCompactionLabel: "Queued compaction",
  rolloverDone: "New segment started",
  modelLabel: "Model",
  tokensUnit: "tokens",
  filterShowing: "Showing",
  clearFilter: "Clear filter",
  // -- PR-12 memory loop --
  approveConvention: "Approve & write convention",
  dismissCheck: "Dismiss",
  proposedConvention: "Proposed convention",
  conflictSuspect: "Possible conflict",
  evidenceLabel: "Evidence",
  edit: "Edit",
  editCognition: "Edit cognition",
  saveCognition: "Save cognition",
  episodeKindChatSegment: "Chat segment",
  episodeKindAgentRun: "Agent run",
  eventsLabel: "events",
  reflectionReasonNoModel: "No model available",
  reflectionReasonNoNewEvents: "Up to date",
  episodeTimelineTitle: "Episode timeline",
  reflectionStatusTitle: "Reflection status",
  reflectNow: "Reflect now",
  reflectionSucceeded: "Succeeded",
  reflectionSkipped: "Skipped (no model)",
  reflectionFailed: "Failed",
  lastReflection: "Last reflection",
  reflectionCursor: "Cursor",
  pendingNewEvents: "pending events",
  pendingBookmarks: "new bookmarks",
  pendingEpisodes: "new episodes",
  reflectModelLabel: "Reflection model",
  noEventsInEpisode: "No raw events in this range",
  cognitionSavedMsg: "Cognition saved",
  pendingOpen: "Open",
  pendingConfirmed: "Approved",
  pendingDismissed: "Dismissed",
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
    "向工作区中的执行 Agent 会话派活（角色 dev/review/research；可选 name 作为简短易读的名称标签、可选 model、可选 workspaceId）：先落盘，再由服务端建会话并恰好投递一次，返回委派编号与事件锚点。是否派活、何时派活由用户请求、此 Bot 的简介/工作方式与约定决定。",
  checkDelegation:
    "按编号查询此 Bot 的一次委派（状态、工作区、执行会话、锚点、简要结论），或在未给编号时列出最近委派（已归档的仅在 includeArchived 时返回）。",
  cancelDelegation:
    "取消此 Bot 进行中的一次委派：停止执行会话，并把委派锁定为 cancelled，此后不能再完成或回传。",
  archiveDelegation:
    "归档此 Bot 的一次已完成委派（done/failed/stopped/cancelled），归档后历史仍可读取；是否归档由用户请求、此 Bot 的简介/工作方式与约定决定。",
  updateBotProfile: "更新此 Bot 自身的名称和/或简介（它是谁、负责什么）。不能修改约定，约定只能由用户编辑。",
  botProfile: "简介",
  botProfileHint: "这个 Bot 是谁、负责什么，只属于这个 Bot。",
  saveProfile: "保存简介",
  profileUpdated: "简介已更新",
  convLayerGlobal: "全局",
  convLayerWorkspace: "工作区",
  convLayerBot: "本 Bot",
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
  appHome: "首页",
  appConnected: "已连接",
  appSearchCommands: "搜索命令、Bot、工作区…",
  botsStewards: "BOTS · 管家",
  workspacesSection: "工作区",
  searchBotsWorkspaces: "搜索 Bot 或工作区…",
  showBotSessions: "显示 Bot 会话",
  newWorkspace: "新建工作区",
  newBot: "新建 Bot",
  agentSession: "Agent 会话",
  stewardBot: "管家 Bot",
  executionWorker: "执行 Worker",
  chatMode: "对话",
  terminalMode: "终端",
  filesMode: "文件",
  tasksTab: "任务",
  memoryTab: "记忆",
  sessionTab: "会话",
  backTo: "返回",
  newAgentSession: "新建 Agent 会话",
  newSessionTitle: "新建会话",
  sessionTitleLabel: "会话标题",
  sessionTitleOptional: "（可选）",
  sessionTitleHint: "留空则自动命名",
  createAndOpen: "创建并打开",
  agentSessionDesc: "在该工作区的项目目录下新建一个 Agent 会话，直接与 AI 交互。",
  sessionInfo: "会话信息",
  sessionDetails: "基本信息",
  sessionKind: "会话类型",
  boundWorkspace: "所属工作区",
  localFolder: "本地目录",
  createdAt: "创建时间",
  quickActions: "快捷操作",
  handOffToBot: "交给 Bot 跟进",
  newSessionAction: "新建会话",
  archiveSession: "归档会话",
  archiveConfirmQuestion: "归档这个会话？",
  archiveDelegationConfirmQuestion: "归档这个子 Agent？",
  archivedDelegations: "已归档",
  delegationArchived: "已归档子 Agent",
  archive: "归档",
  agentSessionNote: "工作区独立会话 · 直接在当前项目目录交互",
  noBotForHandoff: "该工作区还没有管家 Bot，可先新建一个 Bot 并关联此工作区",
  handedOffTo: "已交给",
  wsModalDesc: "工作区就是一个项目，关联一个本地目录。创建后无需 Bot，也可以直接在里面新建会话。",
  botModalDesc: "Bot 是叠加在工作区之上的管家，可以关联已有工作区，也可以同时新建一个工作区。",
  botWsLabel: "关联工作区",
  linkExistingWs: "关联已有工作区",
  linkExistingWsDesc: "复用已有项目目录",
  linkNewWs: "同时新建工作区",
  linkNewWsDesc: "绑定一个新的本地目录",
  pickWorkspace: "选择工作区",
  workspaceDirHint: "本机上的绝对路径",
  errAbsolutePath: "请输入以 / 开头的绝对路径",
  errDuplicateBot: "该 Bot 名称已存在",
  errDuplicateWorkspace: "该工作区名称已存在",
  createdWorkspace: "已创建工作区",
  createdBot: "已创建",
  createdSession: "已新建 Agent 会话",
  archivedSession: "已归档会话",
  sessionDefaultPrefix: "会话",
  noMatches: "没有匹配的结果",
  noSessionsHint: "暂无会话 — 点 + 新建",
  noWorkspacesYet: "还没有工作区",
  noBotsYet: "还没有 Bot",
  selectSessionHint: "选择一个 Bot、Worker 或 Agent 会话开始",
  nativeViewUnavailable: "此处无法加载原生视图 — 请在 Coding 中打开此会话",
  loading: "加载中…",
  palettePlaceholder: "输入命令或搜索…",
  paletteNavigate: "选择",
  paletteRun: "执行",
  paletteClose: "关闭",
  paletteCommandsGroup: "命令",
  paletteBotsGroup: "切换 Bot",
  paletteWsGroup: "工作区",
  paletteSessionsGroup: "工作区会话",
  cmdNewWorkspace: "新建工作区",
  cmdNewBot: "新建 Bot",
  cmdToggleBotSessions: "切换工作区显示 Bot 会话",
  cmdNewAgentSession: "在当前工作区新建会话",
  cmdToggleTheme: "切换浅色 / 深色主题",
  cmdToggleInspector: "显示 / 隐藏右侧面板",
  cmdOpenTasks: "打开任务面板",
  cmdOpenMemory: "打开记忆面板",
  cmdOpenSession: "打开会话面板",
  inspectorToggle: "右侧面板",
  themeToggle: "主题",
  switchLanguage: "切换语言 中 / EN",
  tasksCreating: "待确认",
  tasksRunning: "进行中",
  tasksDone: "已完成",
  tasksOther: "失败 / 已取消",
  viewTakeOver: "查看 / 接管",
  statusRunning: "运行中",
  statusWaiting: "待确认",
  statusIdle: "空闲",
  statusDone: "已完成",
  statusCancelled: "已取消",
  statusFailed: "失败",
  statusStopped: "已停止",
  statusCreating: "创建中",
  botsCountUnit: "个 Bot",
  botsCountOne: "个 Bot",
  memorySubConventions: "约定",
  memorySubHistory: "历史版本",
  unsavedChanges: "有未保存的修改",
  savedState: "已保存",
  charsUnit: "字符",
  currentVersion: "当前",
  rollbackToVersion: "回滚到此版本",
  rolledBackMsg: "已回滚",
  rollbackNote: "回滚会先归档当前认知，再恢复所选版本，下一轮生效",
  currentSegment: "当前段",
  compactionThreshold: "压缩阈值",
  autoCompaction: "自动压缩",
  autoOff: "关闭",
  pendingRolloverHint: "换新段已排队，将在下一回合边界执行。",
  stewardManaged: "由管家接管 · 自动压缩关闭",
  stewardManagedLabel: "会话管家",
  stewardOn: "已接管（自动压缩关闭）",
  lastRollover: "最近换段",
  rolloverReasonManual: "手动换段",
  rolloverReasonIdleBoundary: "空闲边界",
  rolloverReasonStale: "陈旧段",
  rolloverReasonOverflow: "上下文溢出",
  rolloverReasonModelSwitch: "模型切换",
  pendingCompactionNote: "压缩已排队",
  pendingCompactionLabel: "排队中的压缩",
  rolloverDone: "已换新段",
  modelLabel: "模型",
  tokensUnit: "tokens",
  filterShowing: "仅显示",
  clearFilter: "清除筛选",
  approveConvention: "批准写入约定",
  dismissCheck: "忽略/驳回",
  proposedConvention: "约定提案",
  conflictSuspect: "疑似冲突",
  evidenceLabel: "证据来源",
  edit: "编辑",
  editCognition: "编辑认知",
  saveCognition: "保存认知",
  episodeKindChatSegment: "对话片段",
  episodeKindAgentRun: "执行记录",
  eventsLabel: "事件",
  reflectionReasonNoModel: "未配置可用模型",
  reflectionReasonNoNewEvents: "暂无新事件",
  episodeTimelineTitle: "阶段时间线",
  reflectionStatusTitle: "整理状态",
  reflectNow: "立即整理",
  reflectionSucceeded: "整理成功",
  reflectionSkipped: "跳过（无可用模型）",
  reflectionFailed: "整理失败",
  lastReflection: "上次整理",
  reflectionCursor: "游标",
  pendingNewEvents: "待整理事件",
  pendingBookmarks: "新书签",
  pendingEpisodes: "新片段",
  reflectModelLabel: "整理模型",
  noEventsInEpisode: "该区间无原始事件",
  cognitionSavedMsg: "认知已保存",
  pendingOpen: "待确认",
  pendingConfirmed: "已批准",
  pendingDismissed: "已忽略",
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

/** Structured rollover reason codes (QA Round 3 P2 polish). */
export type RolloverReasonCode = "manual" | "idle_boundary" | "stale" | "overflow" | "model_switch";

/**
 * Map a stored steward decision reason (prose) to its structured
 * reason code, or null when it matches no known trigger. The UI
 * localizes codes through the catalog — raw English decision prose
 * must never leak into ZH mode (or vice versa).
 */
export function rolloverReasonCode(reason: string | null | undefined): RolloverReasonCode | null {
  if (typeof reason !== "string" || reason.trim().length === 0) return null;
  const text = reason.trim();
  if (text.startsWith("idle_boundary")) return "idle_boundary";
  if (text.startsWith("model_switch")) return "model_switch";
  if (/hard ceiling|overflow/i.test(text)) return "overflow";
  if (/stale/i.test(text)) return "stale";
  if (/manual|pending rollover|user explicitly requested/i.test(text)) return "manual";
  return null;
}

/** Localized label for a rollover reason code ("" when unknown). */
export function rolloverReasonLabel(
  code: string | null | undefined,
  locale?: string | null | undefined,
): string {
  const m = workbenchMessagesForLocale(locale);
  switch (code) {
    case "manual":
      return m.rolloverReasonManual;
    case "idle_boundary":
      return m.rolloverReasonIdleBoundary;
    case "stale":
      return m.rolloverReasonStale;
    case "overflow":
      return m.rolloverReasonOverflow;
    case "model_switch":
      return m.rolloverReasonModelSwitch;
    default:
      return "";
  }
}

/**
 * Localized suffix for a reflection status reason, or `null` when the
 * suffix would be redundant/empty and should be omitted (so a running
 * reflection cleanly shows just `运行中` / `Running`). Known built-in
 * reasons are localized; unknown error strings pass through verbatim.
 */
export function formatReflectionReason(
  status: string,
  reason: string | null | undefined,
  m: (typeof messages)[MessageLocale],
): string | null {
  if (typeof reason !== "string" || reason.trim().length === 0) return null;
  const lower = reason.trim().toLowerCase();
  if (status === "running" && lower === "reflection in progress") return null;
  // PR #17 §3: a succeeded reflection's built-in reason merely restates
  // the status label （整理成功 / Succeeded) — omit the redundant suffix
  // in both locales. ("ok" is the spec's alias; the engine records
  // "succeeded".)
  if ((status === "ok" || status === "succeeded") && lower === "reflection succeeded") return null;
  if (lower === "no_model" || lower === "no model configured") return m.reflectionReasonNoModel;
  if (lower === "no new events" || lower === "up to date") return m.reflectionReasonNoNewEvents;
  return reason;
}

/** Localized label for an episode kind; unknown kinds pass through unchanged. */
export function episodeKindLabel(kind: string, m: (typeof messages)[MessageLocale]): string {
  switch (kind) {
    case "chat_segment":
      return m.episodeKindChatSegment;
    case "agent_run":
      return m.episodeKindAgentRun;
    default:
      return kind;
  }
}
