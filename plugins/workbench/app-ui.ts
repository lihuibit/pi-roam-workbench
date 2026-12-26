// The standalone Workbench app's presentational core (PR #10):
// pure view-models and element-descriptor components for the
// Orca-style 3-column layout (`lihui.workbench.app`), following the
// approved `workbench-ui-demo.html` prototype's design tokens, DOM
// hierarchy, and zh/en copy conventions. Nothing here imports React,
// JSX, node, or the peer: `web-wrappers.ts` wraps these in host
// components (held UI-bridge data, hooks) and `web-host.ts` resolves
// the element factory and peer icons. Every user-visible string
// comes from the locale catalog (`messages.ts`), so one render is
// entirely zh or entirely en — never mixed.

import type {
  BotHeaderView,
  CognitionPanelView,
  ConventionLayer,
  ConventionsView,
  EventRecord,
  LayeredConventionsView,
  WorkbenchBotView,
  WorkbenchSnapshot,
  WorkbenchWorkspaceGroup,
  WorkspaceSessionRecord,
} from "./contract.ts";
import { episodeKindLabel, formatReflectionReason, messages, resolveWorkbenchLocale, rolloverReasonLabel, type MessageLocale } from "./messages.ts";
import { diffLines, formatModelDisplay, formatTokenCount, pendingCheckStatusLabel, reflectionStatusLabel, type PendingCheckDraft, type UiEnv } from "./ui.ts";

export type { MessageLocale } from "./messages.ts";
export { episodeKindLabel, formatModelDisplay, formatReflectionReason };

type Msg = (typeof messages)[MessageLocale];

/** Center mode switcher values. */
export type WorkbenchAppMode = "chat" | "terminal" | "files";
/** Right-inspector tab values (Bot/Worker selection). */
export type WorkbenchAppInspTab = "tasks" | "memory" | "session";
/** Memory sub-tab values. */
export type WorkbenchAppMemTab = "conv" | "cog" | "diff";

/** What the rail/center/inspector currently show. */
export type WorkbenchSelection =
  | { readonly kind: "none" }
  | { readonly kind: "bot"; readonly botId: string }
  | { readonly kind: "worker"; readonly botId: string; readonly execId: string }
  | { readonly kind: "agent"; readonly sessionRecordId: string; readonly workspaceId: string }
  /** A Workspace focused on its own (empty/overview state; no session jumped into). */
  | { readonly kind: "workspace"; readonly workspaceId: string };

/** The creation modals (decoupled, PR #10): workspace alone, Bot (existing/new workspace), Agent Session. */
export type WorkbenchAppModal =
  | { readonly kind: "newWorkspace" }
  | { readonly kind: "newBot"; readonly mode: "existing" | "new" }
  | { readonly kind: "newAgentSession"; readonly workspaceId: string }
  | null;

/** Controlled modal field values (wrapper-owned state). */
export interface WorkbenchAppModalValues {
  readonly workspaceName: string;
  readonly workspaceDir: string;
  readonly botName: string;
  /** New Bot's profile (who it is / what it is responsible for); optional. */
  readonly botProfile: string;
  readonly workspacePick: string;
  readonly sessionTitle: string;
}

export const initialWorkbenchAppModalValues: WorkbenchAppModalValues = {
  workspaceName: "",
  workspaceDir: "",
  botName: "",
  botProfile: "",
  workspacePick: "",
  sessionTitle: "",
};

/** One command-palette row (labels already localized by the builder). */
export interface WorkbenchPaletteItem {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly sub?: string | undefined;
}

/** The environment presentational components render against (host-wired). */
export interface WorkbenchAppEnv {
  h: UiEnv["h"];
  locale?: MessageLocale | undefined;
  icons?: Readonly<Record<string, unknown>> | undefined;
  onSearch?: ((value: string) => void) | undefined;
  onToggleBotSessions?: (() => void) | undefined;
  onOpenNewWorkspace?: (() => void) | undefined;
  onOpenNewBot?: (() => void) | undefined;
  onOpenNewAgentSession?: ((workspaceId: string) => void) | undefined;
  onSelectBot?: ((botId: string) => void) | undefined;
  onSelectWorker?: ((botId: string, execId: string) => void) | undefined;
  onSelectAgentSession?: ((sessionRecordId: string) => void) | undefined;
  onArchiveAgentSession?: ((sessionRecordId: string) => void) | undefined;
  onConfirmArchive?: ((sessionRecordId: string) => void) | undefined;
  onCancelArchive?: (() => void) | undefined;
  onSelectWorkspace?: ((workspaceId: string) => void) | undefined;
  onToggleWorkspaceFilter?: ((workspaceId: string) => void) | undefined;
  onClearWorkspaceFilter?: (() => void) | undefined;
  onToggleBotWorkers?: ((botId: string) => void) | undefined;
  onMode?: ((mode: WorkbenchAppMode) => void) | undefined;
  onInspTab?: ((tab: WorkbenchAppInspTab) => void) | undefined;
  onMemTab?: ((tab: WorkbenchAppMemTab) => void) | undefined;
  onToggleInspector?: (() => void) | undefined;
  onToggleTheme?: (() => void) | undefined;
  onSetLocale?: ((locale: MessageLocale) => void) | undefined;
  onOpenPalette?: (() => void) | undefined;
  onClosePalette?: (() => void) | undefined;
  onPaletteQuery?: ((value: string) => void) | undefined;
  onPaletteRun?: ((id: string) => void) | undefined;
  onPaletteIndex?: ((index: number) => void) | undefined;
  onSaveConventions?: ((botId: string, content: string) => void) | undefined;
  onConventionsDraft?: ((content: string) => void) | undefined;
  /** Memory panel: which convention layer the editor shows/saves. */
  onConventionLayer?: ((layer: ConventionLayer) => void) | undefined;
  /** Memory panel: profile name draft edited (controlled input state). */
  onBotNameDraft?: ((value: string) => void) | undefined;
  /** Memory panel: profile text draft edited (controlled textarea state). */
  onBotProfileDraft?: ((value: string) => void) | undefined;
  /** Memory panel: save this Bot's name/profile (never conventions). */
  onSaveBotProfile?: ((botId: string, input: { name?: string; profile?: string }) => void) | undefined;
  onSelectHistory?: ((name: string) => void) | undefined;
  onRollbackCognition?: ((botId: string, name: string) => void) | undefined;
  /** PR-12: cognition editor draft edited / saved (manual edit archives the old version). */
  onCognitionDraft?: ((content: string) => void) | undefined;
  onSaveCognition?: ((botId: string, content: string) => void) | undefined;
  /** PR #16: enter cognition edit mode (view → editor). */
  onStartEditCognition?: (() => void) | undefined;
  /** PR #16: leave cognition edit mode without saving (editor → view). */
  onCancelEditCognition?: (() => void) | undefined;
  /** PR-12: pending-check layer/text draft edited. */
  onPendingDraft?: ((checkId: string, patch: PendingCheckDraft) => void) | undefined;
  /** PR-12: approve/dismiss one pending check from the UI. */
  onApprovePendingCheck?: ((botId: string, checkId: string, layer: ConventionLayer, text: string) => void) | undefined;
  onDismissPendingCheck?: ((botId: string, checkId: string) => void) | undefined;
  /** PR-12: expand/collapse one timeline episode (raw events load on expand). */
  onExpandEpisode?: ((botId: string, episodeId: number) => void) | undefined;
  /** PR-12: manual reflection trigger (“立即整理”). */
  onRequestReflection?: ((botId: string) => void) | undefined;
  onRollover?: ((sessionId: string) => void) | undefined;
  onCancelDelegation?: ((botId: string, execId: string) => void) | undefined;
  /** PR #19: first tap on a terminal task card's Archive button arms the inline confirmation. */
  onArchiveDelegation?: ((botId: string, execId: string) => void) | undefined;
  /** PR #19: confirmed archive of a sub-agent from the tasks panel. */
  onConfirmArchiveDelegation?: ((botId: string, execId: string) => void) | undefined;
  /** PR #19: dismiss the armed archive confirmation without archiving. */
  onCancelArchiveDelegation?: (() => void) | undefined;
  /** PR #19: expand/collapse the archived section of the tasks panel. */
  onToggleArchivedTasks?: (() => void) | undefined;
  onTogglePendingCheck?: ((checkId: string) => void) | undefined;
  onHandoffBotChange?: ((botId: string) => void) | undefined;
  onHandOffAgentSession?: ((sessionRecordId: string, botId: string | null) => void) | undefined;
  onModalField?: ((field: keyof WorkbenchAppModalValues, value: string) => void) | undefined;
  onModalMode?: ((mode: "existing" | "new") => void) | undefined;
  onSubmitModal?: (() => void) | undefined;
  onCloseModal?: (() => void) | undefined;
}

/** Everything the 3-column shell draws from (wrapper-fetched, presentationally pure). */
export interface WorkbenchAppProps {
  readonly snapshot: WorkbenchSnapshot | null;
  readonly selection: WorkbenchSelection;
  readonly search: string;
  readonly wsFilter: string | null;
  readonly showBotSessions: boolean;
  readonly expandedBots: readonly string[];
  readonly mode: WorkbenchAppMode;
  readonly inspTab: WorkbenchAppInspTab;
  readonly memTab: WorkbenchAppMemTab;
  readonly inspectorOpen: boolean;
  readonly theme: "light" | "dark";
  readonly header: BotHeaderView | null;
  readonly conventions: ConventionsView | null;
  readonly conventionsDraft: string | null;
  /** All three convention layers when loaded (preferred over `conventions`); null keeps the legacy single-layer editor. */
  readonly layered?: LayeredConventionsView | null | undefined;
  /** Selected convention layer in the memory editor (default "bot"). */
  readonly conventionLayer?: ConventionLayer | undefined;
  /** Profile editor drafts; null falls back to the Bot record's name/role. */
  readonly profileNameDraft?: string | null | undefined;
  readonly profileDraft?: string | null | undefined;
  readonly cognition: CognitionPanelView | null;
  readonly selectedHistoryName: string;
  readonly pendingChecksDone: readonly string[];
  /** PR-12: manual cognition draft (null = the saved text), pending drafts, timeline expansion. */
  readonly cognitionDraft?: string | null | undefined;
  /** PR #16: cognition view/edit toggle (default false = view `wb-md-view` only). */
  readonly editingCognition?: boolean | undefined;
  /** PR #18 §3: Bot whose manual reflection was just clicked locally (shows 运行中 regardless of polled status). */
  readonly reflectionPendingBotId?: string | null | undefined;
  readonly pendingDrafts?: Readonly<Record<string, PendingCheckDraft>> | undefined;
  readonly expandedEpisodeIds?: readonly number[] | undefined;
  readonly episodeEventsById?: Readonly<Record<number, readonly EventRecord[]>> | undefined;
  readonly handoffBotId: string;
  /** Record id awaiting archive confirmation in the Session Info panel, else null. */
  readonly confirmingArchiveRecordId?: string | null | undefined;
  /** PR #19: exec id whose task-card archive confirmation is armed, else null. */
  readonly confirmingArchiveExecId?: string | null | undefined;
  /** PR #19: archived section expanded in the tasks panel (collapsed by default). */
  readonly archivedTasksExpanded?: boolean | undefined;
  readonly nativeView: unknown;
  readonly homeHref: string;
  readonly error: string | null;
  readonly notice: string | null;
  /**
   * Rollover banner as STRUCTURED status (QA Round 1 P2-4): a message
   * key + params, rendered through the locale catalog at render time
   * — never a pre-rendered string, so EN never leaks ZH text and a
   * 中/EN switch re-renders the banner in the new language.
   */
  readonly rolloverNotice: RolloverNoticeView | null;
  readonly paletteOpen: boolean;
  readonly paletteQuery: string;
  readonly paletteHighlight: number;
  readonly paletteItems: readonly WorkbenchPaletteItem[];
  readonly modal: WorkbenchAppModal;
  readonly modalValues: WorkbenchAppModalValues;
  readonly locale?: MessageLocale | undefined;
}

/** Structured rollover banner (QA Round 1 P2-4): key + params, localized at render. */
export type RolloverNoticeView =
  | { readonly kind: "done"; readonly part: number; readonly epoch: number }
  | { readonly kind: "doneGeneric" }
  | { readonly kind: "pending" };

/** Render a structured rollover notice through the locale catalog. */
export function rolloverNoticeText(notice: RolloverNoticeView, m: Msg): string {
  switch (notice.kind) {
    case "done":
      return `${m.rolloverDone} · ${m.part} ${notice.part} · ${m.epoch} ${notice.epoch}`;
    case "pending":
      return m.pendingRolloverHint;
    case "doneGeneric":
      return m.rolloverDone;
  }
}

function msg(env: WorkbenchAppEnv, explicit?: string | null | undefined): Msg {
  return messages[resolveWorkbenchLocale(explicit ?? env.locale)];
}

function fieldValue(event: { target?: { value?: unknown } } | undefined): string {
  return typeof event?.target?.value === "string" ? event.target.value : "";
}

/** One peer icon (or a marked span headlessly): `<svg>`-free, factory-built. */
function wbIcon(env: WorkbenchAppEnv, name: string, cls = "wb-ic sm"): unknown {
  const icon = env.icons?.[name];
  if (icon !== undefined && icon !== null) {
    return env.h(icon, { "aria-hidden": "true", className: cls });
  }
  return env.h("span", { "aria-hidden": "true", className: cls, "data-icon": name });
}

const BOT_COLORS = ["#6366F1", "#0D9488", "#D97706", "#DB2777", "#2563EB", "#7C3AED", "#059669"];

/** Deterministic avatar color per Bot id (the prototype's palette). */
export function workbenchBotColor(botId: string): string {
  let hash = 0;
  for (const ch of botId) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return BOT_COLORS[hash % BOT_COLORS.length] ?? BOT_COLORS[0]!;
}

/** Two-letter avatar initials (the prototype's rule). */
export function workbenchInitials(name: string): string {
  return name.slice(0, 2).replace(/^./, (c) => c.toUpperCase());
}

/** `~/…`-shortened directory for chips/rail rows (`/home/<user>/…` → `~/…`). */
export function shortWorkbenchPath(dir: string): string {
  return dir.replace(/^\/home\/[^/]+/, "~");
}

/** Local `YYYY-MM-DD HH:mm` for a timestamp (number or date string); raw value when unparseable. */
export function formatLocalTimestamp(value: number | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Bot count with English pluralization (`1 Bot`, otherwise `N Bots`); zh uses the unit form. */
export function workbenchBotCountLabel(count: number, m: Msg): string {
  return `${count} ${count === 1 ? m.botsCountOne : m.botsCountUnit}`;
}

/** HH:MM for an epoch-ms timestamp (rail session times). */
export function workbenchTimeLabel(createdAt: number): string {
  const d = new Date(createdAt);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** An Agent Session's display title: the user's title, else the localized default. */
export function agentSessionTitle(
  record: WorkspaceSessionRecord,
  m: Msg,
  indexInWorkspace: number,
): string {
  return record.title ?? `${m.sessionDefaultPrefix} #${indexInWorkspace + 1}`;
}

/** The exec status pill kind + localized label for one delegation status. */
export function workbenchStatusLabel(status: string, m: Msg): string {
  switch (status) {
    case "creating":
      return m.statusCreating;
    case "running":
      return m.statusRunning;
    case "done":
      return m.statusDone;
    case "failed":
      return m.statusFailed;
    case "stopped":
      return m.statusStopped;
    case "cancelled":
      return m.statusCancelled;
    default:
      return status;
  }
}

/**
 * PR #19: how a sub-agent is named everywhere it appears — its trimmed
 * human-readable `name` when set, else the raw `execId`.
 */
export function delegationDisplayName(exec: { name?: string | null; execId: string }): string {
  const name = typeof exec.name === "string" ? exec.name.trim() : "";
  return name.length > 0 ? name : exec.execId;
}

/** PR #19: the `title` attribute carrying the exec id for debugging (named rows keep `<name> · <execId>`). */
export function delegationTitle(exec: { name?: string | null; execId: string }): string {
  const name = typeof exec.name === "string" ? exec.name.trim() : "";
  return name.length > 0 ? `${name} · ${exec.execId}` : exec.execId;
}

/** PR #19: archived executions are hidden from sidebars/badges/active groups. */
export function isArchivedExec(exec: { archivedAt?: number | null | undefined }): boolean {
  return exec.archivedAt != null;
}

/** Bot live-status summary over its executions: running count, else idle. */
export function workbenchBotStatus(view: WorkbenchBotView, m: Msg): { kind: "run" | "idle"; label: string } {
  const run = view.executions.filter((e) => e.status === "creating" || e.status === "running").length;
  if (run > 0) return { kind: "run", label: `${m.statusRunning} · ${run}` };
  return { kind: "idle", label: m.statusIdle };
}

/** The selected Bot view (by bot selection or a worker's owner), else null. */
export function selectedBotView(snapshot: WorkbenchSnapshot | null, selection: WorkbenchSelection): WorkbenchBotView | null {
  if (snapshot === null) return null;
  const botId =
    selection.kind === "bot" || selection.kind === "worker" ? selection.botId : null;
  if (botId === null) return null;
  for (const group of snapshot.workspaces) {
    const found = group.bots.find((view) => view.bot.botId === botId);
    if (found) return found;
  }
  return null;
}

/** The selected Agent Session record (+ its workspace group), else nulls. */
export function selectedAgentSession(
  snapshot: WorkbenchSnapshot | null,
  selection: WorkbenchSelection,
): { record: WorkspaceSessionRecord; group: WorkbenchWorkspaceGroup; index: number } | null {
  if (snapshot === null || selection.kind !== "agent") return null;
  for (const group of snapshot.workspaces) {
    const index = group.agentSessions.findIndex((r) => r.sessionRecordId === selection.sessionRecordId);
    const record = index >= 0 ? group.agentSessions[index] : undefined;
    if (record) return { record, group, index };
  }
  return null;
}

/** The palette's commands/search entries for one shell state (localized here, actions in the wrapper). */
export function workbenchPaletteItems(
  snapshot: WorkbenchSnapshot | null,
  selection: WorkbenchSelection,
  props: { locale?: string | null | undefined },
): WorkbenchPaletteItem[] {
  const m = messages[resolveWorkbenchLocale(props.locale)];
  const items: WorkbenchPaletteItem[] = [
    { id: "new-workspace", group: m.paletteCommandsGroup, label: m.cmdNewWorkspace },
    { id: "new-bot", group: m.paletteCommandsGroup, label: m.cmdNewBot },
    { id: "toggle-bot-sessions", group: m.paletteCommandsGroup, label: m.cmdToggleBotSessions },
    { id: "new-agent-session", group: m.paletteCommandsGroup, label: m.cmdNewAgentSession },
    { id: "edit-conventions", group: m.paletteCommandsGroup, label: m.editConventions },
    { id: "open-tasks", group: m.paletteCommandsGroup, label: m.cmdOpenTasks },
    { id: "open-memory", group: m.paletteCommandsGroup, label: m.cmdOpenMemory },
    { id: "open-session", group: m.paletteCommandsGroup, label: m.cmdOpenSession },
    { id: "toggle-theme", group: m.paletteCommandsGroup, label: m.cmdToggleTheme },
    { id: "toggle-inspector", group: m.paletteCommandsGroup, label: m.cmdToggleInspector },
    { id: "toggle-locale", group: m.paletteCommandsGroup, label: m.switchLanguage },
  ];
  if (snapshot !== null) {
    for (const group of snapshot.workspaces) {
      for (const view of group.bots) {
        items.push({
          id: `bot:${view.bot.botId}`,
          group: m.paletteBotsGroup,
          label: view.bot.name,
          sub: group.workspace.name,
        });
      }
    }
    for (const group of snapshot.workspaces) {
      group.agentSessions.forEach((record, index) => {
        items.push({
          id: `agent:${record.sessionRecordId}`,
          group: m.paletteSessionsGroup,
          label: agentSessionTitle(record, m, index),
          sub: group.workspace.name,
        });
      });
    }
    for (const group of snapshot.workspaces) {
      items.push({
        id: `workspace:${group.workspace.workspaceId}`,
        group: m.paletteWsGroup,
        label: group.workspace.name,
        sub: group.workspace.dir,
      });
    }
  }
  void selection;
  return items;
}

/** Filter palette items by query (label/sub, case-insensitive). */
export function filterWorkbenchPaletteItems(
  items: readonly WorkbenchPaletteItem[],
  query: string,
): WorkbenchPaletteItem[] {
  const q = query.trim().toLowerCase();
  if (q.length === 0) return [...items];
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(q) || (item.sub ?? "").toLowerCase().includes(q),
  );
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function botRow(
  props: WorkbenchAppProps,
  env: WorkbenchAppEnv,
  m: Msg,
  group: WorkbenchWorkspaceGroup,
  view: WorkbenchBotView,
  expanded: boolean,
  searchActive: boolean,
): unknown {
  const { h } = env;
  const selection = props.selection;
  const selected =
    (selection.kind === "bot" && selection.botId === view.bot.botId) ||
    (selection.kind === "worker" && selection.botId === view.bot.botId);
  const status = workbenchBotStatus(view, m);
  // PR #19: archived sub-agents never appear under the Bot.
  const visibleExecutions = view.executions.filter((exec) => !isArchivedExec(exec));
  const showWorkers = visibleExecutions.length > 0 && (expanded || selected || searchActive);
  const children: unknown[] = [
    h(
      "div",
      {
        className: `wb-bot-row${selected ? " sel" : ""}`,
        "data-bot-row": view.bot.botId,
        onClick: () => env.onSelectBot?.(view.bot.botId),
      },
      h(
        "span",
        { className: "wb-avatar", style: { background: workbenchBotColor(view.bot.botId) } },
        workbenchInitials(view.bot.name),
      ),
      h(
        "div",
        { className: "wb-bot-main" },
        h("div", { className: "wb-bot-name" }, view.bot.name),
        h(
          "div",
          { className: "wb-bot-sub" },
          wbIcon(env, "FolderIcon", "wb-ic xs"),
          h("span", null, group.workspace.name),
        ),
      ),
      h("span", { className: `wb-pill ${status.kind}` }, status.label),
      visibleExecutions.length > 0
        ? h(
            "button",
            {
              className: "wb-iconbtn wb-chevbtn",
              "data-toggle-workers": view.bot.botId,
              "aria-expanded": showWorkers,
              title: view.bot.name,
              onClick: (event: { stopPropagation?: () => void } | undefined) => {
                event?.stopPropagation?.();
                env.onToggleBotWorkers?.(view.bot.botId);
              },
            },
            wbIcon(env, "ChevronRightIcon", "wb-ic xs"),
          )
        : null,
    ),
  ];
  if (showWorkers) {
    children.push(
      h(
        "div",
        { className: "wb-workers" },
        ...visibleExecutions.map((exec) => {
          const wsel = selection.kind === "worker" && selection.execId === exec.execId;
          const named = typeof exec.name === "string" && exec.name.trim().length > 0;
          return h(
            "div",
            {
              className: `wb-worker${wsel ? " sel" : ""}`,
              "data-worker-row": exec.execId,
              title: delegationTitle(exec),
              onClick: () => env.onSelectWorker?.(view.bot.botId, exec.execId),
            },
            h("span", { className: `wb-dot ${exec.status === "running" || exec.status === "creating" ? "run" : exec.status === "done" ? "done" : exec.status === "failed" ? "wait" : "idle"}` }),
            // Names are prose (no mono look); unnamed rows keep the mono id.
            h("span", { className: named ? "wb-wn plain" : "wb-wn" }, delegationDisplayName(exec)),
            h("span", { className: "wb-ws" }, workbenchStatusLabel(exec.status, m)),
          );
        }),
      ),
    );
  }
  return h(
    "div",
    { className: `wb-bot${selected ? " sel" : ""}${showWorkers ? " open" : ""}`, "data-bot": view.bot.botId },
    ...children,
  );
}

function workspaceBlock(
  props: WorkbenchAppProps,
  env: WorkbenchAppEnv,
  m: Msg,
  group: WorkbenchWorkspaceGroup,
): unknown {
  const { h } = env;
  const agents = group.agentSessions;
  const workers: Array<{ view: WorkbenchBotView; exec: WorkbenchBotView["executions"][number] }> = [];
  if (props.showBotSessions) {
    for (const view of group.bots) {
      // PR #19: archived sub-agents never appear under a Workspace.
      for (const exec of view.executions) {
        if (!isArchivedExec(exec)) workers.push({ view, exec });
      }
    }
  }
  const children: unknown[] = [
    h(
      "div",
      {
        className: `wb-ws-item${props.wsFilter === group.workspace.workspaceId ? " sel" : ""}`,
        "data-workspace-row": group.workspace.workspaceId,
        title: group.workspace.dir,
        onClick: () =>
          env.onSelectWorkspace !== undefined
            ? env.onSelectWorkspace(group.workspace.workspaceId)
            : env.onToggleWorkspaceFilter?.(group.workspace.workspaceId),
      },
      h("span", { className: "wb-ws-ic" }, wbIcon(env, "FolderIcon")),
      h(
        "div",
        { className: "wb-ws-main" },
        h(
          "div",
          { className: "wb-ws-name" },
          group.workspace.name,
          h("span", { className: "wb-cnt" }, workbenchBotCountLabel(group.bots.length, m)),
        ),
        h("div", { className: "wb-ws-path mono" }, shortWorkbenchPath(group.workspace.dir)),
      ),
      h(
        "button",
        {
          className: "wb-ws-add",
          "data-new-agent-session": group.workspace.workspaceId,
          "aria-label": m.newAgentSession,
          title: m.newAgentSession,
          onClick: (event: { stopPropagation?: () => void } | undefined) => {
            event?.stopPropagation?.();
            env.onOpenNewAgentSession?.(group.workspace.workspaceId);
          },
        },
        wbIcon(env, "AddIcon", "wb-ic sm"),
      ),
    ),
  ];
  if (agents.length > 0 || workers.length > 0) {
    const rows: unknown[] = [];
    agents.forEach((record, index) => {
      const sel = props.selection.kind === "agent" && props.selection.sessionRecordId === record.sessionRecordId;
      rows.push(
        h(
          "div",
          {
            className: `wb-agentrow${sel ? " sel" : ""}`,
            "data-agent-session-row": record.sessionRecordId,
            title: agentSessionTitle(record, m, index),
            onClick: () => env.onSelectAgentSession?.(record.sessionRecordId),
          },
          h("span", { className: "wb-aic" }, wbIcon(env, "TerminalIcon", "wb-ic xs")),
          h("span", { className: "wb-an" }, agentSessionTitle(record, m, index)),
          h("span", { className: "wb-at" }, workbenchTimeLabel(record.createdAt)),
          h(
            "button",
            {
              className: "wb-arch",
              "data-archive-agent-session": record.sessionRecordId,
              title: m.archive,
              "aria-label": m.archive,
              onClick: (event: { stopPropagation?: () => void } | undefined) => {
                event?.stopPropagation?.();
                env.onArchiveAgentSession?.(record.sessionRecordId);
              },
            },
            wbIcon(env, "ArchiveIcon", "wb-ic xs"),
          ),
        ),
      );
    });
    for (const worker of workers) {
      const exec = worker.exec;
      const sel =
        props.selection.kind === "worker" &&
        props.selection.botId === worker.view.bot.botId &&
        props.selection.execId === exec.execId;
      const named = typeof exec.name === "string" && exec.name.trim().length > 0;
      rows.push(
        h(
          "div",
          {
            className: `wb-agentrow botmade${sel ? " sel" : ""}`,
            "data-worker-session-row": exec.execId,
            title: delegationTitle(exec),
            onClick: () => env.onSelectWorker?.(worker.view.bot.botId, exec.execId),
          },
          h("span", { className: `wb-dot ${exec.status === "running" || exec.status === "creating" ? "run" : exec.status === "done" ? "done" : "idle"}` }),
          h("span", { className: named ? "wb-an" : "wb-an mono" }, delegationDisplayName(exec)),
          h("span", { className: "wb-src-tag" }, worker.view.bot.name),
        ),
      );
    }
    children.push(h("div", { className: "wb-agentrows" }, ...rows));
  } else {
    children.push(h("div", { className: "wb-ws-empty" }, m.noSessionsHint));
  }
  return h("div", { className: "wb-ws-block", "data-workspace-block": group.workspace.workspaceId }, ...children);
}

/** Left rail: search, Bots · Stewards, Workspaces (+ Bot-sessions toggle), creation footer. */
export function WorkbenchLeftRail(props: WorkbenchAppProps, env: WorkbenchAppEnv): unknown {
  const { h } = env;
  const m = msg(env, props.locale);
  const q = props.search.trim().toLowerCase();
  const snapshot = props.snapshot;
  const groups = snapshot?.workspaces ?? [];
  const matchesBot = (group: WorkbenchWorkspaceGroup, view: WorkbenchBotView): boolean => {
    if (props.wsFilter !== null && group.workspace.workspaceId !== props.wsFilter) return false;
    if (q.length === 0) return true;
    return (
      view.bot.name.toLowerCase().includes(q) ||
      group.workspace.name.toLowerCase().includes(q) ||
      // PR #19: search matches sub-agent names too, ignoring archived rows.
      view.executions.some(
        (e) =>
          !isArchivedExec(e) &&
          (e.execId.toLowerCase().includes(q) || (e.name ?? "").toLowerCase().includes(q)),
      )
    );
  };
  const matchesWorkspace = (group: WorkbenchWorkspaceGroup): boolean => {
    if (q.length === 0) return true;
    return (
      group.workspace.name.toLowerCase().includes(q) ||
      group.workspace.dir.toLowerCase().includes(q) ||
      group.bots.some((v) => v.bot.name.toLowerCase().includes(q)) ||
      group.agentSessions.some((r, i) => agentSessionTitle(r, m, i).toLowerCase().includes(q)) ||
      (props.showBotSessions &&
        group.bots.some((v) =>
          v.executions.some(
            (e) =>
              !isArchivedExec(e) &&
              (e.execId.toLowerCase().includes(q) || (e.name ?? "").toLowerCase().includes(q)),
          ),
        ))
    );
  };
  const visibleBots: Array<{ group: WorkbenchWorkspaceGroup; view: WorkbenchBotView }> = [];
  for (const group of groups) {
    for (const view of group.bots) {
      if (matchesBot(group, view)) visibleBots.push({ group, view });
    }
  }
  const visibleWorkspaces = groups.filter(matchesWorkspace);
  const filterGroup =
    props.wsFilter !== null ? groups.find((g) => g.workspace.workspaceId === props.wsFilter) : undefined;
  return h(
    "aside",
    { className: "wb-rail", "data-workbench-rail": "" },
    h(
      "div",
      { className: "wb-rail-search" },
      h(
        "label",
        { className: "wb-searchbox" },
        wbIcon(env, "SearchIcon", "wb-ic sm"),
        h("input", {
          "data-rail-search": "",
          placeholder: m.searchBotsWorkspaces,
          value: props.search,
          onChange: (event: { target?: { value?: unknown } } | undefined) =>
            env.onSearch?.(fieldValue(event)),
        }),
      ),
    ),
    h(
      "div",
      { className: "wb-rail-scroll" },
      h(
        "div",
        { className: "wb-sec-h" },
        h(
          "span",
          null,
          m.botsStewards,
          h("span", { className: "wb-cnt" }, String(visibleBots.length)),
        ),
        h(
          "button",
          {
            className: "wb-add",
            "data-act-new-bot": "",
            title: m.newBot,
            "aria-label": m.newBot,
            onClick: () => env.onOpenNewBot?.(),
          },
          wbIcon(env, "AddIcon", "wb-ic sm"),
        ),
      ),
      filterGroup !== undefined
        ? h(
            "div",
            { className: "wb-filter-chip" },
            wbIcon(env, "FolderIcon", "wb-ic xs"),
            h("span", null, `${m.filterShowing} ${filterGroup.workspace.name}`),
            h(
              "button",
              {
                className: "wb-x",
                "data-act-clear-filter": "",
                title: m.clearFilter,
                "aria-label": m.clearFilter,
                onClick: () => env.onClearWorkspaceFilter?.(),
              },
              wbIcon(env, "CloseIcon", "wb-ic xs"),
            ),
          )
        : null,
      visibleBots.length === 0
        ? h("div", { className: "wb-empty-note" }, q.length > 0 ? m.noMatches : m.noBotsYet)
        : null,
      ...visibleBots.map(({ group, view }) =>
        botRow(props, env, m, group, view, props.expandedBots.includes(view.bot.botId), q.length > 0),
      ),
      h(
        "div",
        { className: "wb-sec-h" },
        h(
          "span",
          null,
          m.workspacesSection,
          h("span", { className: "wb-cnt" }, String(visibleWorkspaces.length)),
        ),
        h(
          "span",
          { className: "wb-sec-actions" },
          h(
            "button",
            {
              className: `wb-bot-toggle${props.showBotSessions ? " on" : ""}`,
              "data-toggle-bot-sessions": "",
              role: "switch",
              "aria-checked": props.showBotSessions,
              title: m.showBotSessions,
              onClick: () => env.onToggleBotSessions?.(),
            },
            h("span", { className: "wb-sw" }),
            m.showBotSessions,
          ),
          h(
            "button",
            {
              className: "wb-add",
              "data-act-new-workspace": "",
              title: m.newWorkspace,
              "aria-label": m.newWorkspace,
              onClick: () => env.onOpenNewWorkspace?.(),
            },
            wbIcon(env, "AddIcon", "wb-ic sm"),
          ),
        ),
      ),
      visibleWorkspaces.length === 0
        ? h("div", { className: "wb-empty-note" }, q.length > 0 ? m.noMatches : m.noWorkspacesYet)
        : null,
      ...visibleWorkspaces.map((group) => workspaceBlock(props, env, m, group)),
    ),
    h(
      "div",
      { className: "wb-rail-foot" },
      h(
        "button",
        { className: "wb-newbtn split", "data-act-new-workspace-foot": "", onClick: () => env.onOpenNewWorkspace?.() },
        wbIcon(env, "AddIcon", "wb-ic sm"),
        h("span", null, m.newWorkspace),
      ),
      h(
        "button",
        { className: "wb-newbtn split", "data-act-new-bot-foot": "", onClick: () => env.onOpenNewBot?.() },
        wbIcon(env, "AddIcon", "wb-ic sm"),
        h("span", null, m.newBot),
      ),
    ),
  );
}

/** Breadcrumb segments for the top bar. */
export function workbenchCrumb(
  snapshot: WorkbenchSnapshot | null,
  selection: WorkbenchSelection,
  m: Msg,
): string[] {
  const botView = selectedBotView(snapshot, selection);
  if (botView !== null) {
    const group = snapshot?.workspaces.find((g) => g.workspace.workspaceId === botView.bot.workspaceId);
    const parts = [group?.workspace.name ?? "", botView.bot.name];
    if (selection.kind === "worker") {
      const exec = botView.executions.find((candidate) => candidate.execId === selection.execId);
      parts.push(exec !== undefined ? delegationDisplayName(exec) : selection.execId);
    }
    return parts.filter((part) => part.length > 0);
  }
  const agent = selectedAgentSession(snapshot, selection);
  if (agent !== null) {
    return [agent.group.workspace.name, agentSessionTitle(agent.record, m, agent.index)];
  }
  if (selection.kind === "workspace") {
    const group = snapshot?.workspaces.find((candidate) => candidate.workspace.workspaceId === selection.workspaceId);
    if (group !== undefined) return [group.workspace.name];
  }
  return [];
}

/** Top bar: home, brand + breadcrumb, ⌘K trigger, theme/inspector toggles, connection. */
export function WorkbenchTopBar(props: WorkbenchAppProps, env: WorkbenchAppEnv): unknown {
  const { h } = env;
  const m = msg(env, props.locale);
  const crumb = workbenchCrumb(props.snapshot, props.selection, m);
  const locale = resolveWorkbenchLocale(props.locale ?? env.locale);
  const themeIcon = "BoltIcon";
  return h(
    "header",
    { className: "wb-titlebar", "data-workbench-topbar": "" },
    h(
      "div",
      { className: "wb-tb-left" },
      h(
        "a",
        { className: "wb-home-pill", href: props.homeHref, "data-act-home": "" },
        wbIcon(env, "ArrowBackIcon", "wb-ic sm"),
        h("span", null, m.appHome),
      ),
      h(
        "span",
        { className: "wb-app-badge" },
        h("span", { className: "wb-mark" }),
        "Workbench",
      ),
      h(
        "div",
        { className: "wb-crumb", "data-workbench-crumb": "" },
        ...crumb.flatMap((part, index) => [
          h("span", { className: "wb-sep", key: `sep-${index}` }, "/"),
          index === crumb.length - 1
            ? h("b", { key: `crumb-${index}` }, part)
            : h("span", { key: `crumb-${index}` }, part),
        ]),
      ),
    ),
    h(
      "div",
      { className: "wb-tb-center" },
      h(
        "button",
        {
          className: "wb-kbtn",
          "data-act-open-palette": "",
          onClick: () => env.onOpenPalette?.(),
        },
        wbIcon(env, "SearchIcon", "wb-ic sm"),
        h("span", { className: "wb-sp" }, m.appSearchCommands),
        h("kbd", null, "⌘K"),
      ),
    ),
    h(
      "div",
      { className: "wb-tb-right" },
      h(
        "div",
        {
          className: "wb-langseg",
          "data-lang-seg": "",
          role: "group",
          "aria-label": m.switchLanguage,
          title: m.switchLanguage,
        },
        h(
          "button",
          {
            className: locale === "zh" ? "on" : "",
            "data-lang": "zh",
            "aria-pressed": locale === "zh",
            onClick: () => env.onSetLocale?.("zh"),
          },
          "中",
        ),
        h(
          "button",
          {
            className: locale === "en" ? "on" : "",
            "data-lang": "en",
            "aria-pressed": locale === "en",
            onClick: () => env.onSetLocale?.("en"),
          },
          "EN",
        ),
      ),
      h(
        "button",
        {
          className: "wb-iconbtn",
          "data-act-toggle-theme": "",
          title: m.themeToggle,
          "aria-label": m.themeToggle,
          onClick: () => env.onToggleTheme?.(),
        },
        wbIcon(env, themeIcon),
      ),
      h(
        "button",
        {
          className: `wb-iconbtn${props.inspectorOpen ? " on" : ""}`,
          "data-act-toggle-inspector": "",
          title: m.inspectorToggle,
          "aria-label": m.inspectorToggle,
          "aria-pressed": props.inspectorOpen,
          onClick: () => env.onToggleInspector?.(),
        },
        wbIcon(env, "DockToRightIcon"),
      ),
      h(
        "span",
        { className: "wb-host", "data-workbench-connection": "" },
        h("span", { className: "wb-dot green" }),
        m.appConnected,
      ),
    ),
  );
}

/** Context header + native-view/fallback center. */
export function WorkbenchCenter(props: WorkbenchAppProps, env: WorkbenchAppEnv): unknown {
  const { h } = env;
  const m = msg(env, props.locale);
  const selection = props.selection;
  const botView = selectedBotView(props.snapshot, selection);
  const agent = selectedAgentSession(props.snapshot, selection);
  const modes: Array<{ mode: WorkbenchAppMode; label: string; icon: string }> = [
    { mode: "chat", label: m.chatMode, icon: "ChatBubbleIcon" },
    { mode: "terminal", label: m.terminalMode, icon: "TerminalIcon" },
    { mode: "files", label: m.filesMode, icon: "DescriptionIcon" },
  ];
  const headChildren: unknown[] = [];
  let title = m.selectSessionHint;
  let titleAttr: string | null = null;
  let roleBadge: unknown = null;
  let dir: string | null = null;
  if (agent !== null) {
    title = agentSessionTitle(agent.record, m, agent.index);
    roleBadge = h("span", { className: "wb-role agent" }, m.agentSession);
    dir = agent.group.workspace.dir;
    headChildren.push(
      h("span", { className: "wb-avatar wb-ctx-avatar" }, wbIcon(env, "TerminalIcon", "wb-ic sm")),
    );
  } else if (botView !== null) {
    const group = props.snapshot?.workspaces.find((g) => g.workspace.workspaceId === botView.bot.workspaceId);
    dir = group?.workspace.dir ?? null;
    if (selection.kind === "worker") {
      const exec = botView.executions.find((candidate) => candidate.execId === selection.execId);
      title = exec !== undefined ? delegationDisplayName(exec) : selection.execId;
      titleAttr = exec !== undefined ? delegationTitle(exec) : selection.execId;
      roleBadge = h("span", { className: "wb-role worker" }, m.executionWorker);
      headChildren.push(
        h(
          "button",
          {
            className: "wb-back-link",
            "data-act-back-to-bot": "",
            onClick: () => env.onSelectBot?.(botView.bot.botId),
          },
          wbIcon(env, "ArrowBackIcon", "wb-ic sm"),
          `${m.backTo} ${botView.bot.name}`,
        ),
      );
      headChildren.push(
        h("span", { className: "wb-avatar wb-ctx-avatar" }, wbIcon(env, "SmartToyIcon", "wb-ic sm")),
      );
    } else if (selection.kind === "workspace") {
      const group = props.snapshot?.workspaces.find(
        (candidate) => candidate.workspace.workspaceId === selection.workspaceId,
      );
      title = group?.workspace.name ?? m.selectSessionHint;
      dir = group?.workspace.dir ?? null;
      headChildren.push(
        h("span", { className: "wb-avatar wb-ctx-avatar" }, wbIcon(env, "FolderIcon", "wb-ic sm")),
      );
    } else {
      title = botView.bot.name;
      roleBadge = h("span", { className: "wb-role" }, m.stewardBot);
      headChildren.push(
        h(
          "span",
          {
            className: "wb-avatar wb-ctx-avatar",
            style: { background: workbenchBotColor(botView.bot.botId) },
          },
          workbenchInitials(botView.bot.name),
        ),
      );
    }
  }
  headChildren.push(
    h("span", { className: "wb-ctx-title", ...(titleAttr !== null ? { title: titleAttr } : {}) }, title),
  );
  if (roleBadge !== null) headChildren.push(roleBadge);
  if (dir !== null) {
    headChildren.push(
      h(
        "span",
        { className: "wb-chip", title: dir },
        wbIcon(env, "FolderIcon", "wb-ic xs"),
        h("span", { className: "wb-mono" }, shortWorkbenchPath(dir)),
      ),
    );
  }
  if (botView !== null && props.header !== null) {
    headChildren.push(
      h(
        "span",
        { className: "wb-chip wb-seg-ep", "data-ctx-seg-epoch": "" },
        wbIcon(env, "LayersIcon", "wb-ic xs"),
        `${m.part} ${props.header.part} · ${m.epoch} ${props.header.epoch}`,
      ),
    );
  }
  headChildren.push(
    h(
      "div",
      { className: "wb-modes", role: "tablist", "data-mode-switcher": "" },
      ...modes.map((entry) =>
        h(
          "button",
          {
            className: props.mode === entry.mode ? "on" : "",
            "data-mode": entry.mode,
            role: "tab",
            "aria-selected": props.mode === entry.mode,
            onClick: () => env.onMode?.(entry.mode),
          },
          wbIcon(env, entry.icon, "wb-ic xs"),
          entry.label,
        ),
      ),
    ),
  );
  const hasSession =
    agent !== null ||
    (botView !== null && (selection.kind === "worker" || botView.bot.sessionId !== null));
  const body =
    props.nativeView !== null && props.nativeView !== undefined ? props.nativeView : null;
  return h(
    "main",
    { className: "wb-center", "data-workbench-center": "" },
    h("div", { className: "wb-ctx-h", "data-workbench-ctx": "" }, ...headChildren),
    body !== null
      ? h("div", { className: "wb-native-view wb-session-frame-host", "data-native-view-host": props.mode }, body)
      : h(
          "div",
          { className: "wb-stream", "data-workbench-fallback": "" },
          h(
            "div",
            { className: "wb-thread" },
            h(
              "div",
              { className: "wb-fallback-panel" },
              h("div", { className: "wb-fallback-title" }, title),
              h(
                "p",
                { className: "wb-fallback-text" },
                hasSession ? m.nativeViewUnavailable : m.selectSessionHint,
              ),
            ),
          ),
        ),
  );
}

function taskGroupsOf(executions: WorkbenchBotView["executions"], m: Msg): Array<{ key: string; label: string; items: WorkbenchBotView["executions"] }> {
  const creating = executions.filter((e) => e.status === "creating");
  const running = executions.filter((e) => e.status === "running");
  const done = executions.filter((e) => e.status === "done");
  const other = executions.filter((e) => e.status !== "creating" && e.status !== "running" && e.status !== "done");
  return [
    { key: "creating", label: m.tasksCreating, items: creating },
    { key: "running", label: m.tasksRunning, items: running },
    { key: "done", label: m.tasksDone, items: done },
    { key: "other", label: m.tasksOther, items: other },
  ].filter((group) => group.items.length > 0);
}

function taskCard(
  props: WorkbenchAppProps,
  env: WorkbenchAppEnv,
  m: Msg,
  view: WorkbenchBotView,
  exec: WorkbenchBotView["executions"][number],
  archived: boolean,
): unknown {
  const { h } = env;
  const sel =
    props.selection.kind === "worker" &&
    props.selection.botId === view.bot.botId &&
    props.selection.execId === exec.execId;
  const named = typeof exec.name === "string" && exec.name.trim().length > 0;
  const modelLabel = exec.model ? formatModelDisplay(exec.model) : null;
  const terminal =
    exec.status === "done" || exec.status === "failed" || exec.status === "stopped" || exec.status === "cancelled";
  const actions: unknown[] = [
    h(
      "button",
      {
        className: "wb-btn sm",
        "data-act-open-worker": exec.execId,
        onClick: () => env.onSelectWorker?.(view.bot.botId, exec.execId),
      },
      wbIcon(env, "VisibilityIcon", "wb-ic xs"),
      m.viewTakeOver,
    ),
  ];
  if (!archived && (exec.status === "creating" || exec.status === "running")) {
    actions.push(
      h(
        "button",
        {
          className: "wb-btn sm danger",
          "data-act-cancel-worker": exec.execId,
          onClick: () => env.onCancelDelegation?.(view.bot.botId, exec.execId),
        },
        m.cancel,
      ),
    );
  }
  if (!archived && terminal) {
    actions.push(
      h(
        "button",
        {
          className: "wb-btn sm",
          "data-act-archive-worker": exec.execId,
          onClick: () => env.onArchiveDelegation?.(view.bot.botId, exec.execId),
        },
        wbIcon(env, "ArchiveIcon", "wb-ic xs"),
        m.archive,
      ),
    );
  }
  const confirming = !archived && props.confirmingArchiveExecId === exec.execId;
  return h(
    "div",
    {
      className: `wb-task${sel ? " sel" : ""}${archived ? " archived" : ""}`,
      "data-task": exec.execId,
      title: delegationTitle(exec),
      key: exec.execId,
    },
    h(
      "div",
      { className: "wb-task-top" },
      h("span", { className: `wb-dot ${exec.status === "running" || exec.status === "creating" ? "run" : exec.status === "done" ? "done" : exec.status === "failed" ? "wait" : "idle"}` }),
      h("span", { className: named ? "wb-wn plain" : "wb-wn mono" }, delegationDisplayName(exec)),
      h("span", { className: "wb-pill idle" }, workbenchStatusLabel(exec.status, m)),
    ),
    h(
      "div",
      { className: "wb-task-sum" },
      `${exec.role} · ${workbenchStatusLabel(exec.status, m)}${modelLabel !== null && modelLabel.length > 0 ? ` · ${modelLabel}` : ""}`,
    ),
    h(
      "div",
      { className: "wb-task-meta" },
      ...(named ? [h("span", { className: "wb-mono" }, exec.execId.slice(0, 13))] : []),
      h(
        "span",
        { className: "wb-mono" },
        workbenchTimeLabel(archived ? (exec.archivedAt ?? exec.createdAt) : exec.createdAt),
      ),
    ),
    h("div", { className: "wb-task-actions" }, ...actions),
    confirming
      ? h(
          "div",
          { className: "wb-archive-confirm", "data-archive-confirm": "", role: "alert" },
          h("span", null, m.archiveDelegationConfirmQuestion),
          h(
            "button",
            {
              className: "wb-btn danger",
              "data-act-archive-worker-confirm": exec.execId,
              onClick: () => env.onConfirmArchiveDelegation?.(view.bot.botId, exec.execId),
            },
            m.archive,
          ),
          h(
            "button",
            {
              className: "wb-btn",
              "data-act-archive-worker-cancel": exec.execId,
              onClick: () => env.onCancelArchiveDelegation?.(),
            },
            m.cancel,
          ),
        )
      : null,
  );
}

function tasksPanel(props: WorkbenchAppProps, env: WorkbenchAppEnv, m: Msg, view: WorkbenchBotView): unknown {
  const { h } = env;
  // PR #19: active groups list only unarchived rows; archived rows get
  // their own collapsed-by-default section at the bottom.
  const unarchived = view.executions.filter((exec) => !isArchivedExec(exec));
  const archived = view.executions.filter((exec) => isArchivedExec(exec));
  const groups = taskGroupsOf(unarchived, m);
  if (groups.length === 0 && archived.length === 0) {
    return h("div", { className: "wb-empty-note" }, m.none);
  }
  const children: unknown[] = [
    ...groups.flatMap((group) => [
      h(
        "div",
        { className: "wb-grp-h", key: `g-${group.key}` },
        group.label,
        h("span", { className: "wb-n" }, String(group.items.length)),
      ),
      ...group.items.map((exec) => taskCard(props, env, m, view, exec, false)),
    ]),
  ];
  if (archived.length > 0) {
    const expanded = props.archivedTasksExpanded === true;
    children.push(
      h(
        "button",
        {
          className: "wb-archived-h",
          "data-archived-tasks-toggle": "",
          "aria-expanded": expanded,
          key: "archived-h",
          onClick: () => env.onToggleArchivedTasks?.(),
        },
        wbIcon(env, "ChevronRightIcon", "wb-ic xs"),
        `${m.archivedDelegations} (${archived.length})`,
      ),
    );
    if (expanded) {
      children.push(
        h(
          "div",
          { key: "archived-list" },
          ...archived.map((exec) => taskCard(props, env, m, view, exec, true)),
        ),
      );
    }
  }
  return h("div", null, ...children);
}

function memoryPanel(props: WorkbenchAppProps, env: WorkbenchAppEnv, m: Msg, view: WorkbenchBotView): unknown {
  const { h } = env;
  const botId = view.bot.botId;
  const subpills = h(
    "div",
    { className: "wb-subpills" },
    h(
      "button",
      { className: props.memTab === "conv" ? "on" : "", "data-mem-tab": "conv", onClick: () => env.onMemTab?.("conv") },
      m.memorySubConventions,
    ),
    h(
      "button",
      { className: props.memTab === "cog" ? "on" : "", "data-mem-tab": "cog", onClick: () => env.onMemTab?.("cog") },
      m.cognitionTitle,
    ),
    h(
      "button",
      { className: props.memTab === "diff" ? "on" : "", "data-mem-tab": "diff", onClick: () => env.onMemTab?.("diff") },
      m.memorySubHistory,
    ),
  );
  if (props.memTab === "conv") {
    const layered = props.layered ?? null;
    const layer: ConventionLayer = props.conventionLayer ?? "bot";
    const content = layered !== null ? layered[layer] : (props.conventions?.content ?? "");
    const draft = props.conventionsDraft ?? content;
    const dirty = draft !== content;
    const filePath =
      layered === null
        ? `bots/${botId}/conventions.md`
        : layer === "global"
          ? "global/conventions.md"
          : layer === "workspace"
            ? `workspaces/${layered.workspaceId}/conventions.md`
            : `bots/${botId}/conventions.md`;
    // Profile editor (this Bot's own name/profile — never conventions):
    // drafts fall back to the registry record until the user types.
    const savedName = view.bot.name;
    const savedProfile = view.bot.role;
    const nameDraft = props.profileNameDraft ?? savedName;
    const profileDraft = props.profileDraft ?? savedProfile;
    const profileDirty = nameDraft !== savedName || profileDraft !== savedProfile;
    const layerPills =
      layered === null
        ? null
        : h(
            "div",
            { className: "wb-subpills", "data-conv-layers": "" },
            (
              [
                ["global", m.convLayerGlobal],
                ["workspace", m.convLayerWorkspace],
                ["bot", m.convLayerBot],
              ] as Array<[ConventionLayer, string]>
            ).map(([key, label]) =>
              h(
                "button",
                {
                  className: layer === key ? "on" : "",
                  "data-conv-layer": key,
                  onClick: () => env.onConventionLayer?.(key),
                },
                label,
              ),
            ),
          );
    return h(
      "div",
      null,
      subpills,
      h(
        "div",
        { className: "wb-field" },
        h("label", null, m.botName),
        h("input", {
          "data-profile-name": "",
          value: nameDraft,
          onChange: (event: { target?: { value?: unknown } } | undefined) =>
            env.onBotNameDraft?.(fieldValue(event)),
        }),
      ),
      h(
        "div",
        { className: "wb-field" },
        h("label", null, m.botProfile),
        h("textarea", {
          className: "wb-md-edit wb-profile-edit",
          "data-profile-editor": "",
          spellCheck: false,
          rows: 3,
          placeholder: m.botProfileHint,
          value: profileDraft,
          onChange: (event: { target?: { value?: unknown } } | undefined) =>
            env.onBotProfileDraft?.(fieldValue(event)),
        }),
        h("div", { className: "wb-hint" }, m.botProfileHint),
      ),
      h(
        "div",
        { className: "wb-md-foot" },
        h("span", { className: "wb-sp" }),
        h(
          "button",
          {
            className: "wb-btn primary sm",
            "data-act-save-profile": "",
            disabled: !profileDirty,
            onClick: () => env.onSaveBotProfile?.(botId, { name: nameDraft, profile: profileDraft }),
          },
          wbIcon(env, "CheckIcon", "wb-ic xs"),
          m.saveProfile,
        ),
      ),
      layerPills,
      h(
        "div",
        { className: "wb-file-h" },
        wbIcon(env, "DescriptionIcon", "wb-ic xs"),
        h("span", { className: "wb-mono" }, filePath),
        dirty
          ? h("span", { className: "wb-unsaved" }, `● ${m.unsavedChanges}`)
          : h("span", { className: "wb-saved" }, wbIcon(env, "CheckIcon", "wb-ic xs"), m.savedState),
      ),
      h("textarea", {
        className: "wb-md-edit",
        "data-conventions-editor": "",
        spellCheck: false,
        value: draft,
        onChange: (event: { target?: { value?: unknown } } | undefined) =>
          env.onConventionsDraft?.(fieldValue(event)),
      }),
      h(
        "div",
        { className: "wb-md-foot" },
        h("span", { className: "wb-cc" }, `${draft.length} ${m.charsUnit}`),
        h("span", { className: "wb-sp" }),
        h(
          "button",
          {
            className: "wb-btn primary sm",
            "data-act-save-conventions": "",
            disabled: !dirty,
            onClick: () => env.onSaveConventions?.(botId, draft),
          },
          wbIcon(env, "CheckIcon", "wb-ic xs"),
          m.save,
        ),
      ),
    );
  }
  if (props.memTab === "cog") {
    const cognitionDraft = props.cognitionDraft ?? props.cognition?.current ?? "";
    const editingCognition = props.editingCognition ?? false;
    const rs = props.cognition?.reflectionStatus;
    const reflectionPending = props.reflectionPendingBotId === botId;
    const episodes = props.cognition?.episodes ?? [];
    const expandedIds = props.expandedEpisodeIds ?? [];
    return h(
      "div",
      null,
      subpills,
      h(
        "div",
        { className: "wb-file-h" },
        wbIcon(env, "DescriptionIcon", "wb-ic xs"),
        h("span", { className: "wb-mono" }, `bots/${botId}/cognition.md`),
        editingCognition
          ? null
          : h(
              "button",
              {
                className: "wb-btn sm",
                "data-act-edit-cognition": "",
                onClick: () => env.onStartEditCognition?.(),
              },
              m.edit,
            ),
      ),
      editingCognition
        ? h("textarea", {
            className: "wb-md-edit",
            "data-cognition-editor": "",
            spellCheck: false,
            value: cognitionDraft,
            onChange: (event: { target?: { value?: unknown } } | undefined) =>
              env.onCognitionDraft?.(fieldValue(event)),
          })
        : h(
            "pre",
            { className: "wb-md-view", "data-cognition-current": "" },
            props.cognition?.current ?? "",
          ),
      editingCognition
        ? h(
            "div",
            { className: "wb-md-foot" },
            h("span", { className: "wb-sp" }),
            h(
              "button",
              {
                className: "wb-btn sm",
                "data-act-cancel-cognition": "",
                onClick: () => env.onCancelEditCognition?.(),
              },
              m.cancel,
            ),
            h(
              "button",
              {
                className: "wb-btn primary sm",
                "data-act-save-cognition": "",
                onClick: () => env.onSaveCognition?.(botId, cognitionDraft),
              },
              wbIcon(env, "CheckIcon", "wb-ic xs"),
              m.saveCognition,
            ),
          )
        : null,
      h(
        "div",
        { className: "wb-card", "data-reflection-status": "" },
        h("h4", null, wbIcon(env, "HistoryIcon", "wb-ic xs"), m.reflectionStatusTitle),
        rs === undefined && !reflectionPending
          ? h("div", { className: "wb-empty-note" }, m.none)
          : rs === undefined
            ? h(
                "div",
                { className: "wb-kv" },
                h("span", { className: "wb-k" }, m.reflectionStatusTitle),
                h("span", { className: "wb-v", "data-reflection-state": "" }, m.statusRunning),
              )
            : h(
              "div",
              null,
              h(
                "div",
                { className: "wb-kv" },
                h("span", { className: "wb-k" }, m.reflectionStatusTitle),
                h(
                  "span",
                  { className: "wb-v", "data-reflection-state": "" },
                  (() => {
                    if (reflectionPending) return m.statusRunning;
                    const reasonText = formatReflectionReason(rs.status, rs.reason, m);
                    return `${reflectionStatusLabel(rs.status, m)}${reasonText !== null ? ` — ${reasonText}` : ""}`;
                  })(),
                ),
              ),
              h(
                "div",
                { className: "wb-kv" },
                h("span", { className: "wb-k" }, m.lastReflection),
                h(
                  "span",
                  {
                    className: "wb-v mono",
                    ...(rs.lastRunAt.length > 0 ? { title: rs.lastRunAt } : {}),
                  },
                  rs.lastRunAt.length > 0 ? formatLocalTimestamp(rs.lastRunAt) : m.none,
                ),
              ),
              h(
                "div",
                { className: "wb-kv" },
                h("span", { className: "wb-k" }, m.reflectionCursor),
                h("span", { className: "wb-v mono" }, `e${rs.lastEventId} / ep${rs.lastEpisodeId}`),
              ),
              h(
                "div",
                { className: "wb-kv" },
                h("span", { className: "wb-k" }, m.pendingNewEvents),
                h(
                  "span",
                  { className: "wb-v mono" },
                  `${rs.pendingEvents} · ${rs.pendingBookmarks} ${m.pendingBookmarks} · ${rs.pendingEpisodes} ${m.pendingEpisodes}`,
                ),
              ),
              h(
                "div",
                { className: "wb-kv" },
                h("span", { className: "wb-k" }, m.reflectModelLabel),
                h(
                  "span",
                  {
                    className: "wb-v mono",
                    ...(rs.reflectModel != null && rs.reflectModel.length > 0 ? { title: rs.reflectModel } : {}),
                  },
                  formatModelDisplay(rs.reflectModel) ?? m.none,
                ),
              ),
            ),
        h(
          "button",
          {
            className: "wb-btn sm",
            "data-act-reflect-now": "",
            disabled: reflectionPending,
            "aria-busy": reflectionPending,
            onClick: () => env.onRequestReflection?.(botId),
          },
          wbIcon(env, "HistoryIcon", "wb-ic xs"),
          m.reflectNow,
        ),
      ),
      h("h4", { className: "wb-card-title" }, m.episodeTimelineTitle),
      episodes.length === 0
        ? h("div", { className: "wb-empty-note", "data-episode-timeline-empty": "" }, m.none)
        : h(
            "div",
            { className: "wb-timeline", "data-episode-timeline": "" },
            ...episodes.map((episode) => {
              const isExpanded = expandedIds.includes(episode.id);
              const loaded = props.episodeEventsById?.[episode.id];
              return h(
                "div",
                { className: "wb-ep", "data-episode": String(episode.id) },
                h(
                  "div",
                  { className: "wb-ep-t" },
                  h("span", { "data-episode-title": String(episode.id) }, episode.title),
                ),
                h(
                  "div",
                  {
                    className: "wb-ep-meta mono",
                    ...(episode.ts.length > 0 ? { title: episode.ts } : {}),
                  },
                  `${episodeKindLabel(episode.kind, m)} · ${episode.ts.length > 0 ? formatLocalTimestamp(episode.ts) : episode.ts} · ${m.eventsLabel} ${episode.startEventId}-${episode.endEventId}`,
                ),
                h("div", { className: "wb-ep-sum" }, episode.summary),
                h(
                  "button",
                  {
                    className: "wb-btn sm ghost",
                    "data-episode-expand": String(episode.id),
                    onClick: () => env.onExpandEpisode?.(botId, episode.id),
                  },
                  isExpanded ? m.collapse : m.expand,
                ),
                isExpanded
                  ? h(
                      "div",
                      { className: "wb-ep-evlist", "data-episode-events": String(episode.id) },
                      loaded === undefined
                        ? h("div", { className: "wb-ep-ev" }, m.loading)
                        : loaded.length === 0
                          ? h("div", { className: "wb-ep-ev" }, m.noEventsInEpisode)
                          : loaded.map((event) =>
                              h(
                                "div",
                                { className: "wb-ep-ev mono", key: String(event.id) },
                                `[#e${event.id}] ${event.actor}/${event.kind}: ${event.content}`,
                              ),
                            ),
                    )
                  : null,
              );
            }),
          ),
    );
  }
  const history = props.cognition?.history ?? [];
  const selectedName =
    history.find((entry) => entry.name === props.selectedHistoryName)?.name ??
    history[0]?.name ??
    "";
  const selected = history.find((entry) => entry.name === selectedName);
  const diff = selected ? diffLines(selected.content, props.cognition?.current ?? "") : [];
  const adds = diff.filter((line) => line.kind === "add").length;
  const dels = diff.filter((line) => line.kind === "delete").length;
  return h(
    "div",
    null,
    subpills,
    h(
      "div",
      { className: "wb-file-h" },
      wbIcon(env, "HistoryIcon", "wb-ic xs"),
      h("span", { className: "wb-mono" }, `bots/${botId}/cognition.history/`),
    ),
    history.length === 0
      ? h("div", { className: "wb-empty-note" }, m.noHistory)
      : h(
          "div",
          { className: "wb-timeline" },
          ...history.map((entry) => {
            const isSel = entry.name === selectedName;
            return h(
              "div",
              {
                className: `wb-ep${isSel ? " sel" : ""}`,
                "data-history-entry": entry.name,
                onClick: () => env.onSelectHistory?.(entry.name),
              },
              h(
                "div",
                { className: "wb-ep-t" },
                h("span", { className: "wb-mono" }, entry.name),
              ),
            );
          }),
        ),
    selected
      ? h(
          "div",
          { className: "wb-diff", "data-cognition-diff": selected.name },
          h(
            "div",
            { className: "wb-diff-h" },
            wbIcon(env, "DescriptionIcon", "wb-ic xs"),
            h("span", { className: "wb-mono" }, "cognition.md"),
            h("span", { className: "wb-sp" }),
            h("span", { className: "wb-add" }, `+${adds}`),
            h("span", { className: "wb-del" }, `−${dels}`),
          ),
          h(
            "pre",
            null,
            ...diff.map((line, index) =>
              h(
                "div",
                {
                  className: `wb-l ${line.kind === "add" ? "add" : line.kind === "delete" ? "del" : ""}`,
                  "data-diff-line": line.kind,
                  key: `${index}`,
                },
                `${line.kind === "add" ? "+ " : line.kind === "delete" ? "- " : "  "}${line.text}`,
              ),
            ),
          ),
          h(
            "div",
            { className: "wb-diff-foot" },
            h("span", { className: "wb-note" }, m.rollbackNote),
            h("span", { className: "wb-sp" }),
            h(
              "button",
              {
                className: "wb-btn sm",
                "data-act-rollback-cognition": selected.name,
                onClick: () => env.onRollbackCognition?.(botId, selected.name),
              },
              wbIcon(env, "HistoryIcon", "wb-ic xs"),
              m.rollbackToVersion,
            ),
          ),
        )
      : null,
  );
}

function sessionPanel(props: WorkbenchAppProps, env: WorkbenchAppEnv, m: Msg, view: WorkbenchBotView): unknown {
  const { h } = env;
  const header = props.header;
  const rawSessionModel = header?.effectiveModel ?? view.bot.mainModel ?? null;
  const checks = props.cognition?.pendingChecks ?? [];
  const usageDenominator = header?.windowTokens ?? header?.usableTokens ?? header?.contextTokens;
  const usageText =
    header === null
      ? m.contextUnknown
      : header.percent !== null && header.contextTokens !== null && usageDenominator != null
        ? `${header.percent}% · ${formatTokenCount(header.contextTokens)} / ${formatTokenCount(usageDenominator)}`
        : header.contextTokens !== null
          ? `${header.contextTokens} ${m.tokensUnit}`
          : m.contextUnknown;
  return h(
    "div",
    null,
    h(
      "div",
      { className: "wb-big-seg" },
      h(
        "div",
        { className: "wb-stat" },
        h("div", { className: "wb-k" }, m.currentSegment),
        h("div", { className: "wb-v" }, header !== null ? `${m.part} ${header.part}` : "—"),
      ),
      h(
        "div",
        { className: "wb-stat" },
        h("div", { className: "wb-k" }, m.epoch),
        h("div", { className: "wb-v" }, header !== null ? `${m.epoch} ${header.epoch}` : "—"),
      ),
    ),
    h(
      "div",
      { className: "wb-card" },
      h("h4", null, wbIcon(env, "LayersIcon", "wb-ic xs"), m.contextUsage),
      h(
        "div",
        { className: "wb-kv" },
        h("span", { className: "wb-k" }, m.contextUsage),
        h("span", { className: "wb-v mono", "data-session-usage": "" }, usageText),
      ),
      header !== null && header.percent !== null
        ? h("div", { className: "wb-bar" }, h("i", { style: { width: `${header.percent}%` } }))
        : null,
      h(
        "div",
        { className: "wb-kv" },
        h("span", { className: "wb-k" }, m.autoCompaction),
        h("span", { className: "wb-v" }, m.autoOff),
      ),
      h(
        "div",
        { className: "wb-kv" },
        h("span", { className: "wb-k" }, m.stewardManagedLabel),
        h("span", { className: "wb-v" }, m.stewardOn),
      ),
      header?.lastRolloverReason && rolloverReasonLabel(header.lastRolloverReason, props.locale ?? env.locale)
        ? h(
            "div",
            { className: "wb-kv" },
            h("span", { className: "wb-k" }, m.lastRollover),
            h(
              "span",
              { className: "wb-v", "data-last-rollover": "" },
              rolloverReasonLabel(header.lastRolloverReason, props.locale ?? env.locale),
            ),
          )
        : null,
      header?.pendingCompaction
        ? h(
            "div",
            { className: "wb-kv" },
            h("span", { className: "wb-k" }, m.pendingCompactionLabel),
            h("span", { className: "wb-v", "data-pending-compaction": "" }, m.pendingCompactionNote),
          )
        : null,
      h(
        "div",
        { className: "wb-kv" },
        h("span", { className: "wb-k" }, m.modelLabel),
        h(
          "span",
          {
            className: "wb-v",
            "data-session-model": "",
            ...(rawSessionModel != null && rawSessionModel.length > 0 ? { title: rawSessionModel } : {}),
          },
          // Effective model (PR #15): configured mainModel, else the
          // bound session's composer selection carried by the header —
          // the board fallback keeps older headers working. PR #16:
          // provider-UUID prefix stripped for display, full raw in title.
          formatModelDisplay(rawSessionModel) ?? m.none,
        ),
      ),
    ),
    h(
      "div",
      { className: "wb-card" },
      h(
        "h4",
        null,
        wbIcon(env, "MenuBookIcon", "wb-ic xs"),
        m.pendingChecksTitle,
        h("span", { className: "wb-sp" }),
        h(
          "span",
          { className: "wb-mono", "data-pending-open-count": "" },
          String(checks.filter((c) => c.status === "open").length),
        ),
      ),
      checks.length === 0
        ? h("div", { className: "wb-empty-note" }, m.none)
        : null,
      ...checks.map((check) => {
        const done = props.pendingChecksDone.includes(check.id);
        const isOpen = check.status === "open";
        const isProposal = check.type === "proposal";
        const draft = props.pendingDrafts?.[check.id];
        const layer: ConventionLayer = draft?.layer ?? check.suggestedLayer ?? "bot";
        const textValue = draft?.text ?? check.suggestedText ?? check.conventionExcerpt;
        const evidenceIds = [
          ...new Set([
            ...(check.conventionEventId != null ? [check.conventionEventId] : []),
            ...check.evidenceEventIds,
          ]),
        ];
        const stop = (event: { stopPropagation?: () => void } | undefined): void =>
          event?.stopPropagation?.();
        return h(
          "div",
          {
            className: `wb-check${done ? " ok" : ""}`,
            "data-pending-check": check.id,
            onClick: () => env.onTogglePendingCheck?.(check.id),
          },
          h("span", { className: "wb-cb" }, wbIcon(env, "CheckIcon", "wb-ic xs")),
          h(
            "div",
            { className: "wb-t" },
            h(
              "div",
              { className: "wb-check-kind" },
              isProposal ? m.proposedConvention : m.conflictSuspect,
            ),
            check.conventionExcerpt,
            h("div", { className: "wb-check-reason" }, check.suspicion),
            h(
              "div",
              { className: "wb-src mono", "data-pending-evidence": check.id },
              `${m.evidenceLabel}: ${evidenceIds.map((id) => `[#e${id}]`).join(" ") || m.none}`,
            ),
            isOpen && isProposal
              ? h(
                  "div",
                  { className: "wb-check-layers", "data-pending-layers": check.id },
                  (
                    [
                      ["global", m.convLayerGlobal],
                      ["workspace", m.convLayerWorkspace],
                      ["bot", m.convLayerBot],
                    ] as Array<[ConventionLayer, string]>
                  ).map(([key, label]) =>
                    h(
                      "button",
                      {
                        className: layer === key ? "wb-btn primary sm" : "wb-btn sm",
                        "data-pending-layer": `${check.id}:${key}`,
                        onClick: (event: { stopPropagation?: () => void } | undefined) => {
                          stop(event);
                          env.onPendingDraft?.(check.id, { layer: key });
                        },
                      },
                      label,
                    ),
                  ),
                )
              : null,
            isOpen && isProposal
              ? h("textarea", {
                  className: "wb-md-edit wb-check-text",
                  "data-pending-text": check.id,
                  spellCheck: false,
                  rows: 2,
                  value: textValue,
                  // QA Round 1 P1: editing the wording must never bubble
                  // into the card row's done-toggle (green check +
                  // strikethrough) — only Approve/Dismiss change status.
                  onClick: (event: { stopPropagation?: () => void } | undefined) => stop(event),
                  onChange: (event: { target?: { value?: unknown } } | undefined) =>
                    env.onPendingDraft?.(check.id, { text: fieldValue(event) }),
                })
              : null,
            isOpen
              ? h(
                  "div",
                  { className: "wb-check-actions" },
                  h(
                    "button",
                    {
                      className: "wb-btn primary sm",
                      "data-pending-approve": check.id,
                      onClick: (event: { stopPropagation?: () => void } | undefined) => {
                        stop(event);
                        env.onApprovePendingCheck?.(view.bot.botId, check.id, layer, textValue);
                      },
                    },
                    m.approveConvention,
                  ),
                  h(
                    "button",
                    {
                      className: "wb-btn sm",
                      "data-pending-dismiss": check.id,
                      onClick: (event: { stopPropagation?: () => void } | undefined) => {
                        stop(event);
                        env.onDismissPendingCheck?.(view.bot.botId, check.id);
                      },
                    },
                    m.dismissCheck,
                  ),
                )
              : h("div", { className: "wb-src mono" }, pendingCheckStatusLabel(check.status, m)),
          ),
        );
      }),
    ),
    header?.pendingRollover
      ? h("div", { className: "wb-rollover-note" }, m.pendingRolloverHint)
      : null,
    props.rolloverNotice !== null
      ? h(
          "div",
          { className: "wb-rollover-ok", "data-rollover-notice": "" },
          wbIcon(env, "CheckIcon", "wb-ic sm"),
          h("span", null, rolloverNoticeText(props.rolloverNotice, m)),
        )
      : null,
    h(
      "button",
      {
        className: "wb-btn primary wb-full",
        "data-act-rollover": "",
        disabled: header === null,
        onClick: () => {
          if (header !== null) env.onRollover?.(header.sessionId);
        },
      },
      wbIcon(env, "HistoryIcon", "wb-ic sm"),
      m.rolloverButton,
    ),
  );
}

function agentInfoPanel(
  props: WorkbenchAppProps,
  env: WorkbenchAppEnv,
  m: Msg,
  found: NonNullable<ReturnType<typeof selectedAgentSession>>,
): unknown {
  const { h } = env;
  const { record, group, index } = found;
  const title = agentSessionTitle(record, m, index);
  const botsInWs = group.bots.map((view) => view.bot);
  const otherBots = (props.snapshot?.workspaces ?? [])
    .flatMap((g) => g.bots.map((v) => v.bot))
    .filter((bot) => bot.workspaceId !== group.workspace.workspaceId);
  const candidates = [...botsInWs, ...otherBots];
  const handoffValue =
    props.handoffBotId.length > 0 ? props.handoffBotId : (candidates[0]?.botId ?? "");
  return h(
    "div",
    null,
    h(
      "div",
      { className: "wb-sess-hero" },
      h("span", { className: "wb-aic" }, wbIcon(env, "TerminalIcon")),
      h(
        "div",
        { style: { minWidth: 0 } },
        h("div", { className: "wb-nm" }, title),
        h("div", { className: "wb-sub" }, group.workspace.name),
      ),
    ),
    h(
      "div",
      { className: "wb-iso-note", "data-agent-session-note": "" },
      wbIcon(env, "PolicyIcon", "wb-ic sm"),
      h("span", null, m.agentSessionNote),
    ),
    h(
      "div",
      { className: "wb-card" },
      h("h4", null, wbIcon(env, "InfoIcon", "wb-ic xs"), m.sessionDetails),
      h(
        "div",
        { className: "wb-kv" },
        h("span", { className: "wb-k" }, m.sessionKind),
        h("span", { className: "wb-v" }, h("span", { className: "wb-role agent" }, m.agentSession)),
      ),
      h(
        "div",
        { className: "wb-kv" },
        h("span", { className: "wb-k" }, m.boundWorkspace),
        h("span", { className: "wb-v" }, group.workspace.name),
      ),
      h(
        "div",
        { className: "wb-kv wb-block" },
        h("span", { className: "wb-k" }, m.localFolder),
        h("div", { className: "wb-info-path mono" }, group.workspace.dir),
      ),
      h(
        "div",
        { className: "wb-kv" },
        h("span", { className: "wb-k" }, m.createdAt),
        h("span", { className: "wb-v" }, formatLocalTimestamp(record.createdAt)),
      ),
      record.handedOffToBotId !== null
        ? h(
            "div",
            { className: "wb-kv" },
            h("span", { className: "wb-k" }, m.handOffToBot),
            h("span", { className: "wb-v" }, record.handedOffToBotId),
          )
        : null,
    ),
    h(
      "div",
      { className: "wb-card" },
      h("h4", null, wbIcon(env, "AutoAwesomeIcon", "wb-ic xs"), m.quickActions),
      h(
        "div",
        { className: "wb-qa" },
        candidates.length > 0
          ? h(
              "label",
              { className: "wb-field" },
              h("select", {
                "data-handoff-bot-select": "",
                value: handoffValue,
                onChange: (event: { target?: { value?: unknown } } | undefined) =>
                  env.onHandoffBotChange?.(fieldValue(event)),
              }, ...candidates.map((bot) => h("option", { value: bot.botId, key: bot.botId }, bot.name))),
            )
          : h("div", { className: "wb-empty-note" }, m.noBotForHandoff),
        h(
          "button",
          {
            className: "wb-btn",
            "data-act-handoff": record.sessionRecordId,
            disabled: candidates.length === 0,
            onClick: () => env.onHandOffAgentSession?.(record.sessionRecordId, handoffValue.length > 0 ? handoffValue : null),
          },
          wbIcon(env, "ChatBubbleIcon", "wb-ic sm"),
          m.handOffToBot,
        ),
        h(
          "button",
          {
            className: "wb-btn",
            "data-act-new-session-in-ws": group.workspace.workspaceId,
            onClick: () => env.onOpenNewAgentSession?.(group.workspace.workspaceId),
          },
          wbIcon(env, "AddIcon", "wb-ic sm"),
          m.newSessionAction,
        ),
        h(
          "button",
          {
            className: "wb-btn danger",
            "data-act-archive-agent-session": record.sessionRecordId,
            onClick: () => env.onArchiveAgentSession?.(record.sessionRecordId),
          },
          wbIcon(env, "ArchiveIcon", "wb-ic sm"),
          m.archiveSession,
        ),
        props.confirmingArchiveRecordId === record.sessionRecordId
          ? h(
              "div",
              { className: "wb-archive-confirm", "data-archive-confirm": "", role: "alert" },
              h("span", null, m.archiveConfirmQuestion),
              h(
                "button",
                {
                  className: "wb-btn danger",
                  "data-act-archive-confirm": record.sessionRecordId,
                  onClick: () => env.onConfirmArchive?.(record.sessionRecordId),
                },
                m.archiveSession,
              ),
              h(
                "button",
                {
                  className: "wb-btn",
                  "data-act-archive-cancel": record.sessionRecordId,
                  onClick: () => env.onCancelArchive?.(),
                },
                m.cancel,
              ),
            )
          : null,
      ),
    ),
  );
}

/** Right inspector: 3 tabs for Bot/Worker, Session Info for Agent Sessions. */
export function WorkbenchInspector(props: WorkbenchAppProps, env: WorkbenchAppEnv): unknown {
  const { h } = env;
  const m = msg(env, props.locale);
  const agent = selectedAgentSession(props.snapshot, props.selection);
  if (agent !== null) {
    return h(
      "aside",
      { className: "wb-inspector", "data-workbench-inspector": "" },
      h(
        "div",
        { className: "wb-insp-tabs" },
        h(
          "div",
          { className: "wb-insp-single" },
          wbIcon(env, "InfoIcon", "wb-ic sm"),
          m.sessionInfo,
          h("span", { className: "wb-role agent" }, m.agentSession),
        ),
      ),
      h("div", { className: "wb-insp-body" }, agentInfoPanel(props, env, m, agent)),
    );
  }
  const wsSelection = props.selection;
  if (wsSelection.kind === "workspace") {
    const group = props.snapshot?.workspaces.find(
      (candidate) => candidate.workspace.workspaceId === wsSelection.workspaceId,
    );
    if (group !== undefined) {
      return h(
        "aside",
        { className: "wb-inspector", "data-workbench-inspector": "", "data-workspace-overview": "" },
        h(
          "div",
          { className: "wb-insp-tabs" },
          h(
            "div",
            { className: "wb-insp-single" },
            wbIcon(env, "FolderIcon", "wb-ic sm"),
            m.workspacesSection,
          ),
        ),
        h(
          "div",
          { className: "wb-insp-body" },
          h(
            "div",
            { className: "wb-sess-hero" },
            h("span", { className: "wb-aic" }, wbIcon(env, "FolderIcon")),
            h(
              "div",
              { style: { minWidth: 0 } },
              h("div", { className: "wb-nm" }, group.workspace.name),
              h("div", { className: "wb-sub mono" }, group.workspace.dir),
            ),
          ),
          h(
            "div",
            { className: "wb-card" },
            h(
              "div",
              { className: "wb-kv" },
              h("span", { className: "wb-k" }, m.boundWorkspace),
              h("span", { className: "wb-v" }, group.workspace.name),
            ),
            h(
              "div",
              { className: "wb-kv" },
              h("span", { className: "wb-k" }, m.bots),
              h("span", { className: "wb-v" }, workbenchBotCountLabel(group.bots.length, m)),
            ),
            h(
              "div",
              { className: "wb-kv" },
              h("span", { className: "wb-k" }, m.agentSession),
              h("span", { className: "wb-v" }, String(group.agentSessions.length)),
            ),
          ),
          h("div", { className: "wb-empty-note" }, m.selectSessionHint),
        ),
      );
    }
  }
  const view = selectedBotView(props.snapshot, props.selection);
  const tabs = h(
    "div",
    { className: "wb-insp-tabs" },
    h(
      "div",
      { className: "wb-tabs", role: "tablist" },
      h(
        "button",
        {
          className: props.inspTab === "tasks" ? "on" : "",
          "data-insp-tab": "tasks",
          role: "tab",
          "aria-selected": props.inspTab === "tasks",
          onClick: () => env.onInspTab?.("tasks"),
        },
        m.tasksTab,
        view !== null
          ? h("span", { className: "wb-n" }, String(view.executions.filter((exec) => !isArchivedExec(exec)).length))
          : null,
      ),
      h(
        "button",
        {
          className: props.inspTab === "memory" ? "on" : "",
          "data-insp-tab": "memory",
          role: "tab",
          "aria-selected": props.inspTab === "memory",
          onClick: () => env.onInspTab?.("memory"),
        },
        m.memoryTab,
      ),
      h(
        "button",
        {
          className: props.inspTab === "session" ? "on" : "",
          "data-insp-tab": "session",
          role: "tab",
          "aria-selected": props.inspTab === "session",
          onClick: () => env.onInspTab?.("session"),
        },
        m.sessionTab,
        (props.cognition?.pendingChecks.filter((c) => c.status === "open").length ?? 0) > 0
          ? h(
              "span",
              { className: "wb-n", "data-pending-open-count": "" },
              String(props.cognition?.pendingChecks.filter((c) => c.status === "open").length ?? 0),
            )
          : null,
      ),
    ),
  );
  let body: unknown;
  if (view === null) {
    body = h("div", { className: "wb-empty-note" }, m.selectSessionHint);
  } else if (props.inspTab === "tasks") {
    body = tasksPanel(props, env, m, view);
  } else if (props.inspTab === "memory") {
    body = memoryPanel(props, env, m, view);
  } else {
    body = sessionPanel(props, env, m, view);
  }
  return h(
    "aside",
    { className: "wb-inspector", "data-workbench-inspector": "" },
    tabs,
    h("div", { className: "wb-insp-body" }, body),
  );
}

/** ⌘K command palette overlay. */
export function WorkbenchPalette(props: WorkbenchAppProps, env: WorkbenchAppEnv): unknown {
  if (!props.paletteOpen) return null;
  const { h } = env;
  const m = msg(env, props.locale);
  const items = props.paletteItems;
  let lastGroup = "";
  const rows: unknown[] = [];
  items.forEach((item, index) => {
    if (item.group !== lastGroup) {
      rows.push(h("div", { className: "wb-pgroup", key: `g-${index}` }, item.group));
      lastGroup = item.group;
    }
    rows.push(
      h(
        "div",
        {
          className: `wb-pitem${index === props.paletteHighlight ? " hl" : ""}`,
          "data-palette-item": item.id,
          key: item.id,
          onClick: () => env.onPaletteRun?.(item.id),
          onMouseEnter: () => env.onPaletteIndex?.(index),
        },
        h("span", null, item.label),
        item.sub !== undefined ? h("span", { className: "wb-sub" }, item.sub) : null,
      ),
    );
  });
  return h(
    "div",
    {
      className: "wb-overlay show",
      "data-workbench-palette": "",
      onClick: (event: { target?: unknown; currentTarget?: unknown } | undefined) => {
        if (event !== undefined && event.target === event.currentTarget) env.onClosePalette?.();
      },
    },
    h(
      "div",
      { className: "wb-palette", role: "dialog", "aria-label": m.palettePlaceholder },
      h(
        "div",
        { className: "wb-pin" },
        wbIcon(env, "SearchIcon"),
        h("input", {
          "data-palette-input": "",
          placeholder: m.palettePlaceholder,
          value: props.paletteQuery,
          onChange: (event: { target?: { value?: unknown } } | undefined) =>
            env.onPaletteQuery?.(fieldValue(event)),
        }),
        h("kbd", null, "Esc"),
      ),
      h(
        "div",
        { className: "wb-plist" },
        ...(items.length === 0 ? [h("div", { className: "wb-empty-note" }, m.noMatches)] : rows),
      ),
      h(
        "div",
        { className: "wb-pfoot" },
        h("span", null, `↑↓ ${m.paletteNavigate}`),
        h("span", null, `↵ ${m.paletteRun}`),
        h("span", null, `Esc ${m.paletteClose}`),
      ),
    ),
  );
}

function modalShell(
  props: WorkbenchAppProps,
  env: WorkbenchAppEnv,
  title: string,
  desc: string,
  body: unknown[],
): unknown {
  const { h } = env;
  const m = msg(env, props.locale);
  return h(
    "div",
    {
      className: "wb-overlay show",
      "data-workbench-modal": "",
      onClick: (event: { target?: unknown; currentTarget?: unknown } | undefined) => {
        if (event !== undefined && event.target === event.currentTarget) env.onCloseModal?.();
      },
    },
    h(
      "div",
      { className: "wb-modal", role: "dialog", "aria-label": title },
      h(
        "div",
        { className: "wb-modal-h" },
        h("h3", null, title),
        h(
          "button",
          {
            className: "wb-iconbtn",
            "data-modal-close": "",
            "aria-label": m.close,
            title: m.close,
            onClick: () => env.onCloseModal?.(),
          },
          wbIcon(env, "CloseIcon"),
        ),
      ),
      h("div", { className: "wb-modal-d" }, desc),
      h("div", { className: "wb-modal-b" }, ...body),
      props.error !== null
        ? h("div", { className: "wb-modal-err", "data-workbench-error": "" }, props.error)
        : null,
      h(
        "div",
        { className: "wb-modal-f" },
        h(
          "button",
          { className: "wb-btn", "data-modal-cancel": "", onClick: () => env.onCloseModal?.() },
          m.cancel,
        ),
        h(
          "button",
          {
            className: "wb-btn primary",
            "data-modal-submit": "",
            onClick: () => env.onSubmitModal?.(),
          },
          props.modal?.kind === "newAgentSession" ? m.createAndOpen : m.create,
        ),
      ),
    ),
  );
}

function textField(
  env: WorkbenchAppEnv,
  label: string,
  field: keyof WorkbenchAppModalValues,
  value: string,
  opts: { mono?: boolean; hint?: string | undefined; placeholder?: string | undefined } = {},
): unknown {
  const { h } = env;
  return h(
    "div",
    { className: "wb-field" },
    h("label", null, label),
    h("input", {
      className: opts.mono ? "wb-mono" : undefined,
      "data-modal-field": field,
      placeholder: opts.placeholder ?? "",
      value,
      onChange: (event: { target?: { value?: unknown } } | undefined) =>
        env.onModalField?.(field, fieldValue(event)),
    }),
    opts.hint !== undefined ? h("div", { className: "wb-hint" }, opts.hint) : null,
  );
}

/** Decoupled creation modals: ✎ New Workspace / New Bot / New Agent Session. */
export function WorkbenchModals(props: WorkbenchAppProps, env: WorkbenchAppEnv): unknown {
  const { h } = env;
  const m = msg(env, props.locale);
  const modal = props.modal;
  if (modal === null) return null;
  const values = props.modalValues;
  if (modal.kind === "newAgentSession") {
    const group = props.snapshot?.workspaces.find((g) => g.workspace.workspaceId === modal.workspaceId);
    return modalShell(
      props,
      env,
      m.newSessionTitle,
      m.agentSessionDesc,
      [
        h(
          "div",
          { className: "wb-field" },
          h("label", null, m.boundWorkspace),
          h(
            "div",
            { className: "wb-agent-ws" },
            h("span", { className: "wb-ws-ic" }, wbIcon(env, "FolderIcon", "wb-ic sm")),
            h(
              "div",
              { style: { minWidth: 0 } },
              h("div", null, group?.workspace.name ?? modal.workspaceId),
              h("div", { className: "wb-mono wb-ws-path" }, group?.workspace.dir ?? ""),
            ),
          ),
        ),
        textField(env, `${m.sessionTitleLabel} ${m.sessionTitleOptional}`, "sessionTitle", values.sessionTitle, {
          hint: m.sessionTitleHint,
        }),
      ],
    );
  }
  const isBot = modal.kind === "newBot";
  const mode = isBot ? modal.mode : "new";
  const body: unknown[] = [];
  if (isBot) {
    body.push(
      h(
        "div",
        { className: "wb-field" },
        h("label", null, m.botWsLabel),
        h(
          "div",
          { className: "wb-radio-row" },
          h(
            "div",
            {
              className: `wb-radio${mode === "existing" ? " on" : ""}`,
              "data-modal-mode": "existing",
              onClick: () => env.onModalMode?.("existing"),
            },
            h("div", { className: "wb-rt" }, m.linkExistingWs),
            h("div", { className: "wb-rs" }, m.linkExistingWsDesc),
          ),
          h(
            "div",
            {
              className: `wb-radio${mode === "new" ? " on" : ""}`,
              "data-modal-mode": "new",
              onClick: () => env.onModalMode?.("new"),
            },
            h("div", { className: "wb-rt" }, m.linkNewWs),
            h("div", { className: "wb-rs" }, m.linkNewWsDesc),
          ),
        ),
      ),
    );
  }
  if (!isBot || mode === "new") {
    body.push(
      textField(env, m.workspaceName, "workspaceName", values.workspaceName, { placeholder: "my-project" }),
      textField(env, m.workspaceDir, "workspaceDir", values.workspaceDir, {
        mono: true,
        hint: m.workspaceDirHint,
        placeholder: "/home/ubuntu/my-project",
      }),
    );
  } else {
    body.push(
      h(
        "div",
        { className: "wb-field" },
        h("label", null, m.pickWorkspace),
        h(
          "select",
          {
            "data-modal-field": "workspacePick",
            value: values.workspacePick,
            onChange: (event: { target?: { value?: unknown } } | undefined) =>
              env.onModalField?.("workspacePick", fieldValue(event)),
          },
          ...(props.snapshot?.workspaces ?? []).map((group) =>
            h("option", { value: group.workspace.workspaceId, key: group.workspace.workspaceId },
              `${group.workspace.name} — ${group.workspace.dir}`),
          ),
        ),
      ),
    );
  }
  if (isBot) {
    body.push(textField(env, m.botName, "botName", values.botName, { placeholder: "Architect" }));
    body.push(
      h(
        "div",
        { className: "wb-field" },
        h("label", null, m.botProfile),
        h("textarea", {
          className: "wb-md-edit wb-profile-edit",
          "data-modal-field": "botProfile",
          rows: 3,
          placeholder: m.botProfileHint,
          value: values.botProfile,
          onChange: (event: { target?: { value?: unknown } } | undefined) =>
            env.onModalField?.("botProfile", fieldValue(event)),
        }),
        h("div", { className: "wb-hint" }, m.botProfileHint),
      ),
    );
  }
  return modalShell(
    props,
    env,
    isBot ? m.newBot : m.newWorkspace,
    isBot ? m.botModalDesc : m.wsModalDesc,
    body,
  );
}

/** The standalone Workbench app shell: top bar / 3 columns / overlays. */
export function WorkbenchApp(props: WorkbenchAppProps, env: WorkbenchAppEnv): unknown {
  const { h } = env;
  return h(
    "div",
    {
      className: "wb-app wb-root",
      "data-workbench-app": "",
      "data-theme": props.theme,
      "data-locale": resolveWorkbenchLocale(props.locale ?? env.locale),
    },
    WorkbenchTopBar(props, env),
    h(
      "div",
      {
        className: `wb-layout${props.inspectorOpen ? "" : " wb-no-inspector"}`,
        "data-workbench-layout": "",
      },
      WorkbenchLeftRail(props, env),
      WorkbenchCenter(props, env),
      props.inspectorOpen ? WorkbenchInspector(props, env) : null,
    ),
    props.error !== null
      ? h("div", { className: "wb-app-error", "data-workbench-error": "", role: "alert" }, props.error)
      : null,
    props.notice !== null
      ? h("div", { className: "wb-toast", "data-workbench-notice": "" }, props.notice)
      : null,
    WorkbenchPalette(props, env),
    WorkbenchModals(props, env),
  );
}
