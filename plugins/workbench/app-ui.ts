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
  ConventionsView,
  WorkbenchBotView,
  WorkbenchSnapshot,
  WorkbenchWorkspaceGroup,
  WorkspaceSessionRecord,
} from "./contract.ts";
import { messages, resolveWorkbenchLocale, type MessageLocale } from "./messages.ts";
import { diffLines, type UiEnv } from "./ui.ts";

export type { MessageLocale } from "./messages.ts";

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
  | { readonly kind: "agent"; readonly sessionRecordId: string; readonly workspaceId: string };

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
  readonly workspacePick: string;
  readonly sessionTitle: string;
}

export const initialWorkbenchAppModalValues: WorkbenchAppModalValues = {
  workspaceName: "",
  workspaceDir: "",
  botName: "",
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
  onToggleWorkspaceFilter?: ((workspaceId: string) => void) | undefined;
  onClearWorkspaceFilter?: (() => void) | undefined;
  onToggleBotWorkers?: ((botId: string) => void) | undefined;
  onMode?: ((mode: WorkbenchAppMode) => void) | undefined;
  onInspTab?: ((tab: WorkbenchAppInspTab) => void) | undefined;
  onMemTab?: ((tab: WorkbenchAppMemTab) => void) | undefined;
  onToggleInspector?: (() => void) | undefined;
  onToggleTheme?: (() => void) | undefined;
  onOpenPalette?: (() => void) | undefined;
  onClosePalette?: (() => void) | undefined;
  onPaletteQuery?: ((value: string) => void) | undefined;
  onPaletteRun?: ((id: string) => void) | undefined;
  onPaletteIndex?: ((index: number) => void) | undefined;
  onSaveConventions?: ((botId: string, content: string) => void) | undefined;
  onConventionsDraft?: ((content: string) => void) | undefined;
  onSelectHistory?: ((name: string) => void) | undefined;
  onRollbackCognition?: ((botId: string, name: string) => void) | undefined;
  onRollover?: ((sessionId: string) => void) | undefined;
  onCancelDelegation?: ((botId: string, execId: string) => void) | undefined;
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
  readonly cognition: CognitionPanelView | null;
  readonly selectedHistoryName: string;
  readonly pendingChecksDone: readonly string[];
  readonly handoffBotId: string;
  readonly nativeView: unknown;
  readonly homeHref: string;
  readonly error: string | null;
  readonly notice: string | null;
  readonly rolloverNotice: string | null;
  readonly paletteOpen: boolean;
  readonly paletteQuery: string;
  readonly paletteHighlight: number;
  readonly paletteItems: readonly WorkbenchPaletteItem[];
  readonly modal: WorkbenchAppModal;
  readonly modalValues: WorkbenchAppModalValues;
  readonly locale?: MessageLocale | undefined;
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
  const showWorkers = view.executions.length > 0 && (expanded || selected || searchActive);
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
      view.executions.length > 0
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
        ...view.executions.map((exec) => {
          const wsel = selection.kind === "worker" && selection.execId === exec.execId;
          return h(
            "div",
            {
              className: `wb-worker${wsel ? " sel" : ""}`,
              "data-worker-row": exec.execId,
              onClick: () => env.onSelectWorker?.(view.bot.botId, exec.execId),
            },
            h("span", { className: `wb-dot ${exec.status === "running" || exec.status === "creating" ? "run" : exec.status === "done" ? "done" : exec.status === "failed" ? "wait" : "idle"}` }),
            h("span", { className: "wb-wn" }, exec.execId),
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
  const workers: Array<{ view: WorkbenchBotView; execId: string; status: string }> = [];
  if (props.showBotSessions) {
    for (const view of group.bots) {
      for (const exec of view.executions) workers.push({ view, execId: exec.execId, status: exec.status });
    }
  }
  const children: unknown[] = [
    h(
      "div",
      {
        className: `wb-ws-item${props.wsFilter === group.workspace.workspaceId ? " sel" : ""}`,
        "data-workspace-row": group.workspace.workspaceId,
        title: group.workspace.dir,
        onClick: () => env.onToggleWorkspaceFilter?.(group.workspace.workspaceId),
      },
      h("span", { className: "wb-ws-ic" }, wbIcon(env, "FolderIcon")),
      h(
        "div",
        { className: "wb-ws-main" },
        h(
          "div",
          { className: "wb-ws-name" },
          group.workspace.name,
          h("span", { className: "wb-cnt" }, `${group.bots.length} ${m.botsCountUnit}`),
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
      const sel =
        props.selection.kind === "worker" &&
        props.selection.botId === worker.view.bot.botId &&
        props.selection.execId === worker.execId;
      rows.push(
        h(
          "div",
          {
            className: `wb-agentrow botmade${sel ? " sel" : ""}`,
            "data-worker-session-row": worker.execId,
            title: `${worker.execId} · ${worker.view.bot.name}`,
            onClick: () => env.onSelectWorker?.(worker.view.bot.botId, worker.execId),
          },
          h("span", { className: `wb-dot ${worker.status === "running" || worker.status === "creating" ? "run" : worker.status === "done" ? "done" : "idle"}` }),
          h("span", { className: "wb-an mono" }, worker.execId),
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
      view.executions.some((e) => e.execId.toLowerCase().includes(q))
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
        group.bots.some((v) => v.executions.some((e) => e.execId.toLowerCase().includes(q))))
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
    if (selection.kind === "worker") parts.push(selection.execId);
    return parts.filter((part) => part.length > 0);
  }
  const agent = selectedAgentSession(snapshot, selection);
  if (agent !== null) {
    return [agent.group.workspace.name, agentSessionTitle(agent.record, m, agent.index)];
  }
  return [];
}

/** Top bar: home, brand + breadcrumb, ⌘K trigger, theme/inspector toggles, connection. */
export function WorkbenchTopBar(props: WorkbenchAppProps, env: WorkbenchAppEnv): unknown {
  const { h } = env;
  const m = msg(env, props.locale);
  const crumb = workbenchCrumb(props.snapshot, props.selection, m);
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
      title = selection.execId;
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
  headChildren.push(h("span", { className: "wb-ctx-title" }, title));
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
      ? h("div", { className: "wb-native-view", "data-native-view-host": props.mode }, body)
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

function tasksPanel(props: WorkbenchAppProps, env: WorkbenchAppEnv, m: Msg, view: WorkbenchBotView): unknown {
  const { h } = env;
  const groups = taskGroupsOf(view.executions, m);
  if (groups.length === 0) return h("div", { className: "wb-empty-note" }, m.none);
  return h(
    "div",
    null,
    ...groups.flatMap((group) => [
      h(
        "div",
        { className: "wb-grp-h", key: `g-${group.key}` },
        group.label,
        h("span", { className: "wb-n" }, String(group.items.length)),
      ),
      ...group.items.map((exec) => {
        const sel =
          props.selection.kind === "worker" &&
          props.selection.botId === view.bot.botId &&
          props.selection.execId === exec.execId;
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
        if (exec.status === "creating" || exec.status === "running") {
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
        return h(
          "div",
          { className: `wb-task${sel ? " sel" : ""}`, "data-task": exec.execId, key: exec.execId },
          h(
            "div",
            { className: "wb-task-top" },
            h("span", { className: `wb-dot ${exec.status === "running" || exec.status === "creating" ? "run" : exec.status === "done" ? "done" : exec.status === "failed" ? "wait" : "idle"}` }),
            h("span", { className: "wb-wn mono" }, exec.execId),
            h("span", { className: "wb-pill idle" }, workbenchStatusLabel(exec.status, m)),
          ),
          h(
            "div",
            { className: "wb-task-sum" },
            `${exec.role} · ${workbenchStatusLabel(exec.status, m)}`,
          ),
          h(
            "div",
            { className: "wb-task-meta" },
            h("span", { className: "wb-mono" }, workbenchTimeLabel(exec.createdAt)),
          ),
          h("div", { className: "wb-task-actions" }, ...actions),
        );
      }),
    ]),
  );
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
    const content = props.conventions?.content ?? "";
    const draft = props.conventionsDraft ?? content;
    const dirty = draft !== content;
    return h(
      "div",
      null,
      subpills,
      h(
        "div",
        { className: "wb-file-h" },
        wbIcon(env, "DescriptionIcon", "wb-ic xs"),
        h("span", { className: "wb-mono" }, `bots/${botId}/conventions.md`),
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
    return h(
      "div",
      null,
      subpills,
      h(
        "div",
        { className: "wb-file-h" },
        wbIcon(env, "DescriptionIcon", "wb-ic xs"),
        h("span", { className: "wb-mono" }, `bots/${botId}/cognition.md`),
      ),
      h(
        "pre",
        { className: "wb-md-view", "data-cognition-current": "" },
        props.cognition?.current ?? "",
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
  const checks = props.cognition?.pendingChecks ?? [];
  const usageText =
    header === null
      ? m.contextUnknown
      : header.percent !== null && header.contextTokens !== null
        ? `${header.contextTokens} / ${header.usableTokens} ${m.tokensUnit} (${header.percent}%)`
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
        h("span", { className: "wb-k" }, m.modelLabel),
        h("span", { className: "wb-v" }, view.bot.mainModel ?? m.none),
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
        h("span", { className: "wb-mono" }, String(checks.filter((c) => !props.pendingChecksDone.includes(c.id)).length)),
      ),
      checks.length === 0
        ? h("div", { className: "wb-empty-note" }, m.none)
        : null,
      ...checks.map((check) => {
        const done = props.pendingChecksDone.includes(check.id);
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
            check.conventionExcerpt,
            h("div", { className: "wb-src mono" }, check.suspicion),
          ),
        );
      }),
    ),
    header?.pendingRollover
      ? h("div", { className: "wb-rollover-note" }, m.pendingRolloverHint)
      : null,
    props.rolloverNotice !== null
      ? h("div", { className: "wb-rollover-ok", "data-rollover-notice": "" }, wbIcon(env, "CheckIcon", "wb-ic sm"), h("span", null, props.rolloverNotice))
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
      h("h4", null, wbIcon(env, "InfoIcon", "wb-ic xs"), m.sessionInfo),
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
        h("span", { className: "wb-v" }, new Date(record.createdAt).toISOString()),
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
        view !== null ? h("span", { className: "wb-n" }, String(view.executions.length)) : null,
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
        (props.cognition?.pendingChecks.length ?? 0) > 0
          ? h("span", { className: "wb-n" }, String(props.cognition?.pendingChecks.length))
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
      className: "wb-app",
      "data-workbench-app": "",
      "data-theme": props.theme,
      "data-locale": resolveWorkbenchLocale(props.locale ?? env.locale),
    },
    h("style", { "data-workbench-css": "" }, WORKBENCH_CSS),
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

export const WORKBENCH_CSS = `
.wb-app{--wb-bg:#FFFFFF;--wb-sidebar:#F8F9FA;--wb-panel:#FFFFFF;--wb-subtle:#F3F4F6;--wb-hover:#EEF0F3;--wb-active:#E7E9EE;--wb-border:#ECEEF2;--wb-border-strong:#DDE0E6;--wb-ink:#111827;--wb-ink2:#4B5563;--wb-muted:#6B7280;--wb-faint:#9CA3AF;--wb-accent:#4F46E5;--wb-accent-soft:#EEF0FF;--wb-accent-ink:#4338CA;--wb-teal:#0D9488;--wb-teal-soft:#E6F7F5;--wb-amber:#D97706;--wb-amber-soft:#FEF3E2;--wb-green:#16A34A;--wb-green-soft:#E8F7EE;--wb-red:#DC2626;--wb-red-soft:#FDECEC;--wb-code-bg:#F6F7F9;--wb-diff-add-bg:#E9F7EE;--wb-diff-add:#166534;--wb-diff-del-bg:#FDECEC;--wb-diff-del:#991B1B;--wb-shadow:0 12px 32px -8px rgba(17,24,39,.18),0 2px 6px rgba(17,24,39,.06);--wb-mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;--wb-sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",sans-serif;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--wb-bg);color:var(--wb-ink);font-family:var(--wb-sans);font-size:13px;-webkit-font-smoothing:antialiased}
.wb-app[data-theme="dark"]{--wb-bg:#0F1115;--wb-sidebar:#13161B;--wb-panel:#0F1115;--wb-subtle:#191C22;--wb-hover:#1D2129;--wb-active:#232833;--wb-border:#23272F;--wb-border-strong:#2E333D;--wb-ink:#E6E8EC;--wb-ink2:#B6BCC6;--wb-muted:#8B93A1;--wb-faint:#646C7A;--wb-accent:#818CF8;--wb-accent-soft:#1E2140;--wb-accent-ink:#A5B4FC;--wb-teal:#2DD4BF;--wb-teal-soft:#0F2A28;--wb-amber:#FBBF24;--wb-amber-soft:#2E2410;--wb-green:#4ADE80;--wb-green-soft:#10281A;--wb-red:#F87171;--wb-red-soft:#2E1517;--wb-code-bg:#15181E;--wb-diff-add-bg:#10281A;--wb-diff-add:#86EFAC;--wb-diff-del-bg:#2E1517;--wb-diff-del:#FCA5A5;--wb-shadow:0 16px 40px -10px rgba(0,0,0,.6),0 2px 6px rgba(0,0,0,.4)}
.wb-app *{box-sizing:border-box}
.wb-app button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}
.wb-app input,.wb-app textarea,.wb-app select{font:inherit;color:inherit}
.wb-app .wb-mono{font-family:var(--wb-mono)}
.wb-app .wb-ic{width:15px;height:15px;display:inline-flex;flex:none}
.wb-app .wb-ic.sm{width:13px;height:13px}
.wb-app .wb-ic.xs{width:11px;height:11px}
.wb-app .wb-titlebar{height:44px;flex:none;display:flex;align-items:center;gap:8px;padding:0 10px 0 12px;border-bottom:1px solid var(--wb-border);background:var(--wb-sidebar);user-select:none}
.wb-app .wb-tb-left,.wb-app .wb-tb-right{display:flex;align-items:center;gap:6px;min-width:0}
.wb-app .wb-tb-left{flex:1}
.wb-app .wb-tb-right{flex:1;justify-content:flex-end}
.wb-app .wb-tb-center{display:flex;justify-content:center}
.wb-app .wb-home-pill{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 9px 0 7px;border:1px solid var(--wb-border-strong);border-radius:7px;background:var(--wb-bg);color:var(--wb-ink2);font-size:12px;text-decoration:none}
.wb-app .wb-home-pill:hover{background:var(--wb-hover)}
.wb-app .wb-app-badge{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px;border-radius:7px;background:var(--wb-ink);color:var(--wb-bg);font-weight:600;font-size:12px;letter-spacing:.01em}
.wb-app .wb-app-badge .wb-mark{width:14px;height:14px;border-radius:4px;background:linear-gradient(135deg,#818CF8,#2DD4BF);display:inline-block}
.wb-app .wb-crumb{display:flex;align-items:center;gap:6px;color:var(--wb-muted);font-size:12.5px;margin-left:4px;white-space:nowrap;overflow:hidden}
.wb-app .wb-crumb b{color:var(--wb-ink);font-weight:500}
.wb-app .wb-crumb .wb-sep{color:var(--wb-faint)}
.wb-app .wb-kbtn{display:inline-flex;align-items:center;gap:8px;height:28px;padding:0 8px 0 10px;min-width:260px;border:1px solid var(--wb-border-strong);border-radius:8px;background:var(--wb-bg);color:var(--wb-muted);font-size:12.5px}
.wb-app .wb-kbtn:hover{border-color:var(--wb-faint)}
.wb-app .wb-kbtn .wb-sp{flex:1;text-align:left}
.wb-app kbd{font-family:var(--wb-sans);font-size:11px;color:var(--wb-muted);border:1px solid var(--wb-border-strong);border-bottom-width:2px;border-radius:5px;padding:0 5px;line-height:16px;background:var(--wb-subtle)}
.wb-app .wb-iconbtn{width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;color:var(--wb-ink2)}
.wb-app .wb-iconbtn:hover{background:var(--wb-hover);color:var(--wb-ink)}
.wb-app .wb-iconbtn.on{background:var(--wb-active);color:var(--wb-ink)}
.wb-app .wb-host{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px;border-radius:7px;font-size:12px;color:var(--wb-ink2);border:1px solid var(--wb-border);background:var(--wb-bg)}
.wb-app .wb-dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex:none;background:var(--wb-faint)}
.wb-app .wb-dot.green{background:var(--wb-green)}
.wb-app .wb-dot.run{background:var(--wb-teal)}
.wb-app .wb-dot.wait{background:var(--wb-amber)}
.wb-app .wb-dot.done{background:var(--wb-green)}
.wb-app .wb-dot.idle{background:var(--wb-faint)}
.wb-app .wb-layout{flex:1;min-height:0;display:grid;grid-template-columns:268px minmax(0,1fr) 316px;transition:grid-template-columns .18s ease}
.wb-app .wb-layout.wb-no-inspector{grid-template-columns:268px minmax(0,1fr) 0px}
.wb-app .wb-layout.wb-no-inspector .wb-inspector{display:none}
.wb-app .wb-rail{background:var(--wb-sidebar);border-right:1px solid var(--wb-border);display:flex;flex-direction:column;min-height:0}
.wb-app .wb-rail-search{display:flex;gap:6px;padding:10px 10px 6px}
.wb-app .wb-searchbox{flex:1;display:flex;align-items:center;gap:6px;height:28px;padding:0 8px;border:1px solid var(--wb-border-strong);border-radius:7px;background:var(--wb-bg);color:var(--wb-muted)}
.wb-app .wb-searchbox input{border:0;outline:0;background:none;width:100%;font-size:12.5px;color:var(--wb-ink)}
.wb-app .wb-rail-scroll{flex:1;overflow:auto;padding:4px 8px 8px}
.wb-app .wb-sec-h{display:flex;align-items:center;justify-content:space-between;padding:12px 6px 4px 8px;font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--wb-muted);text-transform:uppercase}
.wb-app .wb-sec-h .wb-cnt{font-weight:500;color:var(--wb-faint);margin-left:4px;letter-spacing:0}
.wb-app .wb-sec-h .wb-add{width:20px;height:20px;border-radius:5px;display:inline-flex;align-items:center;justify-content:center;color:var(--wb-muted)}
.wb-app .wb-sec-h .wb-add:hover{background:var(--wb-hover);color:var(--wb-ink)}
.wb-app .wb-filter-chip{display:flex;align-items:center;gap:6px;margin:4px 4px 2px;padding:4px 6px 4px 8px;border-radius:6px;background:var(--wb-accent-soft);color:var(--wb-accent-ink);font-size:11.5px}
.wb-app .wb-filter-chip .wb-x{margin-left:auto;display:inline-flex;border-radius:4px;padding:1px}
.wb-app .wb-bot{border-radius:8px;margin:1px 0}
.wb-app .wb-bot-row{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;cursor:pointer;min-height:40px}
.wb-app .wb-bot-row:hover{background:var(--wb-hover)}
.wb-app .wb-bot.sel>.wb-bot-row{background:var(--wb-active)}
.wb-app .wb-avatar{width:24px;height:24px;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;color:#fff;flex:none;letter-spacing:-.02em}
.wb-app .wb-bot-main{flex:1;min-width:0}
.wb-app .wb-bot-name{display:flex;align-items:center;gap:6px;font-weight:500;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wb-app .wb-bot-sub{display:flex;align-items:center;gap:4px;color:var(--wb-muted);font-size:11.5px;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wb-app .wb-pill{display:inline-flex;align-items:center;gap:4px;height:18px;padding:0 6px;border-radius:999px;font-size:10.5px;font-weight:500;white-space:nowrap;flex:none}
.wb-app .wb-pill.run{background:var(--wb-teal-soft);color:var(--wb-teal)}
.wb-app .wb-pill.idle{background:var(--wb-subtle);color:var(--wb-muted)}
.wb-app .wb-chevbtn{width:20px;height:20px;color:var(--wb-faint)}
.wb-app .wb-bot.open .wb-chevbtn{transform:rotate(90deg)}
.wb-app .wb-workers{margin:1px 0 4px 18px;padding-left:8px;border-left:1px solid var(--wb-border-strong)}
.wb-app .wb-worker{display:flex;align-items:center;gap:5px;padding:4px 6px;border-radius:6px;cursor:pointer;color:var(--wb-ink2);font-size:12px}
.wb-app .wb-worker:hover{background:var(--wb-hover)}
.wb-app .wb-worker.sel{background:var(--wb-active);color:var(--wb-ink)}
.wb-app .wb-worker .wb-wn{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--wb-mono);font-size:11px}
.wb-app .wb-worker .wb-ws{font-size:10px;color:var(--wb-muted);flex:none}
.wb-app .wb-ws-item{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;cursor:pointer;position:relative}
.wb-app .wb-ws-item:hover{background:var(--wb-hover)}
.wb-app .wb-ws-item.sel{background:var(--wb-active)}
.wb-app .wb-ws-ic{width:24px;height:24px;border-radius:7px;border:1px solid var(--wb-border-strong);background:var(--wb-bg);display:inline-flex;align-items:center;justify-content:center;color:var(--wb-ink2);flex:none}
.wb-app .wb-ws-main{flex:1;min-width:0}
.wb-app .wb-ws-name{font-weight:500;font-size:12.5px;display:flex;align-items:center;gap:6px}
.wb-app .wb-ws-name .wb-cnt{margin-left:auto;font-weight:400;color:var(--wb-muted);font-size:11px}
.wb-app .wb-ws-path{font-family:var(--wb-mono);font-size:10.5px;color:var(--wb-muted);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wb-app .wb-ws-add{width:22px;height:22px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;color:var(--wb-faint);flex:none;opacity:.75}
.wb-app .wb-ws-item:hover .wb-ws-add{opacity:1;color:var(--wb-ink2)}
.wb-app .wb-ws-add:hover{background:var(--wb-bg);color:var(--wb-ink);box-shadow:0 0 0 1px var(--wb-border-strong)}
.wb-app .wb-agentrows{margin:1px 0 4px 20px;padding-left:8px;border-left:1px solid var(--wb-border-strong)}
.wb-app .wb-agentrow{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:6px;cursor:pointer;color:var(--wb-ink2);font-size:12px;min-height:26px}
.wb-app .wb-agentrow:hover{background:var(--wb-hover)}
.wb-app .wb-agentrow.sel{background:var(--wb-active);color:var(--wb-ink)}
.wb-app .wb-agentrow .wb-aic{color:var(--wb-ink2);display:inline-flex;flex:none}
.wb-app .wb-agentrow.botmade .wb-aic{color:var(--wb-teal)}
.wb-app .wb-agentrow .wb-an{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wb-app .wb-agentrow .wb-at{font-size:10.5px;color:var(--wb-faint);flex:none}
.wb-app .wb-agentrow .wb-arch{display:none;width:18px;height:18px;border-radius:5px;align-items:center;justify-content:center;color:var(--wb-muted);flex:none}
.wb-app .wb-agentrow:hover .wb-arch{display:inline-flex}
.wb-app .wb-agentrow:hover .wb-at{display:none}
.wb-app .wb-src-tag{font-size:10px;color:var(--wb-muted);background:var(--wb-subtle);border:1px solid var(--wb-border);border-radius:4px;padding:0 4px;line-height:15px;flex:none;max-width:70px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-app .wb-sec-actions{display:inline-flex;align-items:center;gap:4px}
.wb-app .wb-bot-toggle{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 7px 0 4px;border-radius:999px;border:1px solid var(--wb-border-strong);background:var(--wb-bg);font-size:10.5px;font-weight:500;letter-spacing:0;text-transform:none;color:var(--wb-muted)}
.wb-app .wb-bot-toggle .wb-sw{width:18px;height:11px;border-radius:999px;background:var(--wb-border-strong);position:relative;transition:background .15s}
.wb-app .wb-bot-toggle .wb-sw::after{content:"";position:absolute;top:1.5px;left:1.5px;width:8px;height:8px;border-radius:50%;background:#fff;transition:left .15s}
.wb-app .wb-bot-toggle.on{color:var(--wb-ink2)}
.wb-app .wb-bot-toggle.on .wb-sw{background:var(--wb-accent)}
.wb-app .wb-bot-toggle.on .wb-sw::after{left:8.5px}
.wb-app .wb-ws-empty{padding:2px 8px 4px 40px;color:var(--wb-faint);font-size:11px}
.wb-app .wb-rail-foot{display:grid;grid-template-columns:1fr 1fr;gap:6px;border-top:1px solid var(--wb-border);padding:8px}
.wb-app .wb-newbtn{width:100%;display:flex;align-items:center;justify-content:center;gap:6px;height:30px;border:1px dashed var(--wb-border-strong);border-radius:8px;color:var(--wb-ink2);font-size:12.5px}
.wb-app .wb-newbtn.split{font-size:12px}
.wb-app .wb-newbtn:hover{background:var(--wb-hover);border-color:var(--wb-faint);color:var(--wb-ink)}
.wb-app .wb-empty-note{padding:8px 10px;color:var(--wb-faint);font-size:12px}
.wb-app .wb-center{display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--wb-bg)}
.wb-app .wb-ctx-h{height:46px;flex:none;display:flex;align-items:center;gap:8px;padding:0 14px;border-bottom:1px solid var(--wb-border);min-width:0;overflow:hidden}
.wb-app .wb-ctx-h .wb-avatar{width:22px;height:22px;border-radius:6px}
.wb-app .wb-ctx-title{font-weight:600;font-size:13.5px;white-space:nowrap}
.wb-app .wb-role{font-size:10.5px;font-weight:500;padding:1px 6px;border-radius:5px;background:var(--wb-accent-soft);color:var(--wb-accent-ink);white-space:nowrap}
.wb-app .wb-role.worker{background:var(--wb-teal-soft);color:var(--wb-teal)}
.wb-app .wb-role.agent{background:var(--wb-accent-soft);color:var(--wb-accent-ink)}
.wb-app .wb-chip{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 7px;border:1px solid var(--wb-border);border-radius:6px;color:var(--wb-ink2);font-size:11.5px;background:var(--wb-sidebar);white-space:nowrap;min-width:0;overflow:hidden}
.wb-app .wb-chip .wb-mono{font-size:11px;overflow:hidden;text-overflow:ellipsis}
.wb-app .wb-chip.wb-seg-ep{font-family:var(--wb-mono);font-size:11px}
.wb-app .wb-back-link{display:inline-flex;align-items:center;gap:3px;color:var(--wb-muted);font-size:12px;padding:3px 6px;border-radius:6px;white-space:nowrap}
.wb-app .wb-back-link:hover{background:var(--wb-hover);color:var(--wb-ink)}
.wb-app .wb-modes{margin-left:auto;flex:none;display:inline-flex;padding:2px;background:var(--wb-subtle);border-radius:8px;gap:1px}
.wb-app .wb-modes button{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:6px;font-size:12px;color:var(--wb-muted);white-space:nowrap}
.wb-app .wb-modes button.on{background:var(--wb-bg);color:var(--wb-ink);box-shadow:0 0 0 1px var(--wb-border-strong)}
.wb-app .wb-native-view{flex:1;min-height:0;display:flex;flex-direction:column}
.wb-app .wb-stream{flex:1;overflow:auto;padding:18px 0 8px}
.wb-app .wb-thread{max-width:760px;margin:0 auto;padding:0 28px}
.wb-app .wb-fallback-panel{border:1px dashed var(--wb-border-strong);border-radius:12px;padding:18px;text-align:center}
.wb-app .wb-fallback-title{font-weight:600;font-size:14px;margin-bottom:6px}
.wb-app .wb-fallback-text{color:var(--wb-muted);font-size:12.5px;line-height:1.6;margin:0}
.wb-app .wb-inspector{border-left:1px solid var(--wb-border);background:var(--wb-sidebar);display:flex;flex-direction:column;min-height:0;min-width:0;overflow:hidden}
.wb-app .wb-insp-tabs{display:flex;align-items:center;gap:2px;padding:8px 10px;border-bottom:1px solid var(--wb-border)}
.wb-app .wb-insp-tabs .wb-tabs{display:flex;padding:2px;background:var(--wb-subtle);border-radius:8px;gap:1px;flex:1}
.wb-app .wb-insp-tabs .wb-tabs button{flex:1;height:24px;border-radius:6px;font-size:12px;color:var(--wb-muted);display:inline-flex;align-items:center;justify-content:center;gap:5px}
.wb-app .wb-insp-tabs .wb-tabs button.on{background:var(--wb-bg);color:var(--wb-ink);font-weight:500;box-shadow:0 0 0 1px var(--wb-border-strong)}
.wb-app .wb-insp-tabs .wb-tabs .wb-n{font-size:10.5px;color:var(--wb-faint);font-family:var(--wb-mono)}
.wb-app .wb-insp-single{flex:1;height:28px;display:flex;align-items:center;gap:6px;padding:0 8px;font-size:12px;font-weight:500;color:var(--wb-ink)}
.wb-app .wb-insp-single .wb-role{margin-left:auto;font-weight:500}
.wb-app .wb-insp-body{flex:1;overflow:auto;padding:6px 10px 12px}
.wb-app .wb-grp-h{display:flex;align-items:center;gap:6px;padding:9px 4px 5px;font-size:11px;font-weight:600;color:var(--wb-muted);letter-spacing:.03em}
.wb-app .wb-grp-h .wb-n{color:var(--wb-faint);font-weight:500;font-family:var(--wb-mono)}
.wb-app .wb-task{border:1px solid var(--wb-border);border-radius:9px;background:var(--wb-panel);padding:8px 10px;margin-bottom:6px;cursor:pointer}
.wb-app .wb-task:hover{border-color:var(--wb-border-strong)}
.wb-app .wb-task.sel{border-color:var(--wb-accent);box-shadow:0 0 0 2px var(--wb-accent-soft)}
.wb-app .wb-task-top{display:flex;align-items:center;gap:6px}
.wb-app .wb-task-top .wb-wn{font-family:var(--wb-mono);font-size:11.5px;font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-app .wb-task-sum{color:var(--wb-ink2);font-size:12px;line-height:1.5;margin-top:4px}
.wb-app .wb-task-meta{display:flex;align-items:center;gap:5px;color:var(--wb-muted);font-size:11px;margin-top:5px}
.wb-app .wb-task-actions{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
.wb-app .wb-subpills{display:flex;gap:4px;margin:6px 0 10px}
.wb-app .wb-subpills button{height:24px;padding:0 9px;border-radius:999px;border:1px solid var(--wb-border-strong);font-size:11.5px;color:var(--wb-ink2);background:var(--wb-bg)}
.wb-app .wb-subpills button.on{background:var(--wb-ink);color:var(--wb-bg);border-color:var(--wb-ink)}
.wb-app .wb-file-h{display:flex;align-items:center;gap:6px;color:var(--wb-muted);font-size:11px;margin-bottom:6px}
.wb-app .wb-file-h .wb-mono{font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
.wb-app .wb-file-h .wb-saved{color:var(--wb-green);display:inline-flex;align-items:center;gap:3px}
.wb-app .wb-file-h .wb-unsaved{color:var(--wb-amber)}
.wb-app .wb-md-edit{width:100%;min-height:330px;resize:vertical;border:1px solid var(--wb-border-strong);border-radius:9px;background:var(--wb-bg);padding:10px 12px;font-family:var(--wb-mono);font-size:11.5px;line-height:1.7;outline:0;color:var(--wb-ink)}
.wb-app .wb-md-edit:focus{border-color:var(--wb-faint)}
.wb-app .wb-md-view{width:100%;min-height:120px;border:1px solid var(--wb-border);border-radius:9px;background:var(--wb-code-bg);padding:10px 12px;font-family:var(--wb-mono);font-size:11.5px;line-height:1.7;white-space:pre-wrap;overflow:auto;color:var(--wb-ink2);margin:0}
.wb-app .wb-md-foot{display:flex;align-items:center;gap:8px;margin-top:8px;color:var(--wb-muted);font-size:11px}
.wb-app .wb-md-foot .wb-sp,.wb-app .wb-diff-foot .wb-sp{flex:1}
.wb-app .wb-timeline{position:relative;padding-left:16px}
.wb-app .wb-timeline::before{content:"";position:absolute;left:5px;top:6px;bottom:6px;width:1px;background:var(--wb-border-strong)}
.wb-app .wb-ep{position:relative;padding:6px 8px;border-radius:8px;cursor:pointer;margin-bottom:2px}
.wb-app .wb-ep:hover{background:var(--wb-hover)}
.wb-app .wb-ep.sel{background:var(--wb-active)}
.wb-app .wb-ep::before{content:"";position:absolute;left:-14.5px;top:12px;width:8px;height:8px;border-radius:50%;background:var(--wb-sidebar);border:2px solid var(--wb-faint)}
.wb-app .wb-ep-t{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:500}
.wb-app .wb-diff{border:1px solid var(--wb-border-strong);border-radius:9px;overflow:hidden;margin-top:10px;background:var(--wb-panel)}
.wb-app .wb-diff-h{display:flex;align-items:center;gap:6px;padding:6px 9px;border-bottom:1px solid var(--wb-border);background:var(--wb-sidebar);font-size:11px;color:var(--wb-muted)}
.wb-app .wb-diff-h .wb-add{color:var(--wb-green);font-family:var(--wb-mono)}
.wb-app .wb-diff-h .wb-del{color:var(--wb-red);font-family:var(--wb-mono)}
.wb-app .wb-diff pre{margin:0;font-family:var(--wb-mono);font-size:11px;line-height:1.65;overflow:auto;padding:4px 0}
.wb-app .wb-diff .wb-l{display:flex;white-space:pre;padding:0 8px}
.wb-app .wb-diff .wb-l.add{background:var(--wb-diff-add-bg);color:var(--wb-diff-add)}
.wb-app .wb-diff .wb-l.del{background:var(--wb-diff-del-bg);color:var(--wb-diff-del)}
.wb-app .wb-diff-foot{display:flex;align-items:center;gap:8px;padding:7px 9px;border-top:1px solid var(--wb-border)}
.wb-app .wb-diff-foot .wb-note{font-size:10.5px;color:var(--wb-muted);line-height:1.4}
.wb-app .wb-card{border:1px solid var(--wb-border);border-radius:10px;background:var(--wb-panel);padding:10px 12px;margin-bottom:8px}
.wb-app .wb-card h4{margin:0 0 6px;font-size:11.5px;font-weight:600;color:var(--wb-muted);display:flex;align-items:center;gap:6px}
.wb-app .wb-card h4 .wb-sp{flex:1}
.wb-app .wb-kv{display:flex;align-items:center;justify-content:space-between;padding:4px 0;font-size:12.5px}
.wb-app .wb-kv.wb-block{display:block}
.wb-app .wb-kv .wb-k{color:var(--wb-muted)}
.wb-app .wb-kv .wb-v{font-weight:500}
.wb-app .wb-kv .wb-v.wb-mono{font-size:12px}
.wb-app .wb-info-path{font-family:var(--wb-mono);font-size:11px;color:var(--wb-ink2);background:var(--wb-code-bg);border:1px solid var(--wb-border);border-radius:6px;padding:5px 8px;word-break:break-all;margin-top:2px}
.wb-app .wb-big-seg{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:6px 0 8px}
.wb-app .wb-stat{border:1px solid var(--wb-border);border-radius:10px;background:var(--wb-panel);padding:9px 12px}
.wb-app .wb-stat .wb-k{font-size:11px;color:var(--wb-muted)}
.wb-app .wb-stat .wb-v{font-family:var(--wb-mono);font-size:18px;font-weight:600;margin-top:2px}
.wb-app .wb-bar{height:6px;border-radius:3px;background:var(--wb-subtle);position:relative;margin:6px 0}
.wb-app .wb-bar i{display:block;height:100%;background:var(--wb-accent);border-radius:3px}
.wb-app .wb-check{display:flex;align-items:flex-start;gap:8px;padding:6px 0;border-top:1px solid var(--wb-border);font-size:12px;cursor:pointer}
.wb-app .wb-check .wb-cb{width:15px;height:15px;border-radius:4px;border:1.5px solid var(--wb-border-strong);flex:none;display:flex;align-items:center;justify-content:center;color:transparent}
.wb-app .wb-check.ok .wb-cb{background:var(--wb-green);border-color:var(--wb-green);color:#fff}
.wb-app .wb-check.ok .wb-t{color:var(--wb-muted);text-decoration:line-through}
.wb-app .wb-check .wb-src{font-size:10.5px;color:var(--wb-faint);font-family:var(--wb-mono)}
.wb-app .wb-rollover-note{font-size:11.5px;color:var(--wb-muted);padding:6px 2px}
.wb-app .wb-rollover-ok{display:flex;align-items:flex-start;gap:8px;padding:9px 10px;border-radius:9px;background:var(--wb-green-soft);color:var(--wb-green);font-size:12px;line-height:1.5;margin:8px 0}
.wb-app .wb-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;border-radius:7px;border:1px solid var(--wb-border-strong);background:var(--wb-bg);font-size:12px;color:var(--wb-ink);white-space:nowrap}
.wb-app .wb-btn:hover{background:var(--wb-hover)}
.wb-app .wb-btn.sm{height:23px;padding:0 8px;font-size:11.5px;border-radius:6px}
.wb-app .wb-btn.primary{background:var(--wb-ink);color:var(--wb-bg);border-color:var(--wb-ink)}
.wb-app .wb-btn.danger{color:var(--wb-red)}
.wb-app .wb-btn:disabled{opacity:.45;cursor:default}
.wb-app .wb-btn.wb-full{width:100%;justify-content:center;height:32px}
.wb-app .wb-sess-hero{display:flex;align-items:center;gap:10px;padding:6px 2px 10px}
.wb-app .wb-sess-hero .wb-aic{width:30px;height:30px;border-radius:8px;background:var(--wb-accent-soft);color:var(--wb-accent-ink);display:flex;align-items:center;justify-content:center;flex:none}
.wb-app .wb-sess-hero .wb-nm{font-weight:600;font-size:13px;line-height:1.3}
.wb-app .wb-sess-hero .wb-sub{font-size:11px;color:var(--wb-muted);margin-top:1px}
.wb-app .wb-iso-note{display:flex;gap:8px;align-items:flex-start;padding:9px 10px;border-radius:9px;background:var(--wb-subtle);color:var(--wb-ink2);font-size:12px;line-height:1.55;margin-bottom:8px}
.wb-app .wb-qa{display:flex;flex-direction:column;gap:6px}
.wb-app .wb-qa .wb-btn{justify-content:flex-start;height:30px}
.wb-app .wb-overlay{position:fixed;inset:0;background:rgba(17,24,39,.28);display:none;align-items:flex-start;justify-content:center;z-index:50}
.wb-app[data-theme="dark"] .wb-overlay{background:rgba(0,0,0,.5)}
.wb-app .wb-overlay.show{display:flex}
.wb-app .wb-palette{margin-top:12vh;width:560px;max-width:92vw;background:var(--wb-bg);border:1px solid var(--wb-border-strong);border-radius:12px;box-shadow:var(--wb-shadow);overflow:hidden;color:var(--wb-ink)}
.wb-app .wb-palette .wb-pin{display:flex;align-items:center;gap:8px;padding:0 14px;height:46px;border-bottom:1px solid var(--wb-border);color:var(--wb-muted)}
.wb-app .wb-palette .wb-pin input{flex:1;border:0;outline:0;background:none;font-size:14px;color:var(--wb-ink)}
.wb-app .wb-plist{max-height:380px;overflow:auto;padding:6px}
.wb-app .wb-pgroup{padding:8px 8px 4px;font-size:10.5px;font-weight:600;color:var(--wb-faint);letter-spacing:.04em;text-transform:uppercase}
.wb-app .wb-pitem{display:flex;align-items:center;gap:10px;padding:7px 9px;border-radius:7px;font-size:13px;color:var(--wb-ink);cursor:pointer}
.wb-app .wb-pitem.hl{background:var(--wb-active)}
.wb-app .wb-pitem .wb-sub{color:var(--wb-muted);font-size:11.5px;margin-left:auto;font-family:var(--wb-mono);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-app .wb-pfoot{display:flex;gap:14px;padding:7px 14px;border-top:1px solid var(--wb-border);color:var(--wb-faint);font-size:11px;background:var(--wb-sidebar)}
.wb-app .wb-modal{margin-top:12vh;width:470px;max-width:92vw;background:var(--wb-bg);border:1px solid var(--wb-border-strong);border-radius:14px;box-shadow:var(--wb-shadow);overflow:hidden;color:var(--wb-ink)}
.wb-app .wb-modal-h{display:flex;align-items:center;padding:14px 16px 4px}
.wb-app .wb-modal-h h3{margin:0;font-size:14.5px;font-weight:600;flex:1}
.wb-app .wb-modal-d{padding:0 16px 10px;color:var(--wb-muted);font-size:12px;line-height:1.5}
.wb-app .wb-modal-b{padding:4px 16px 6px}
.wb-app .wb-field{margin-bottom:12px}
.wb-app .wb-field label{display:block;font-size:12px;font-weight:500;color:var(--wb-ink2);margin-bottom:5px}
.wb-app .wb-field input,.wb-app .wb-field select{width:100%;height:32px;border:1px solid var(--wb-border-strong);border-radius:8px;background:var(--wb-bg);padding:0 10px;outline:0;font-size:13px}
.wb-app .wb-field input.wb-mono{font-family:var(--wb-mono);font-size:12px}
.wb-app .wb-field input:focus,.wb-app .wb-field select:focus{border-color:var(--wb-accent)}
.wb-app .wb-field .wb-hint{font-size:11px;color:var(--wb-faint);margin-top:4px}
.wb-app .wb-agent-ws{display:flex;align-items:center;gap:8px;padding:7px 10px;border:1px solid var(--wb-border);border-radius:8px;background:var(--wb-sidebar)}
.wb-app .wb-radio-row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.wb-app .wb-radio{border:1px solid var(--wb-border-strong);border-radius:9px;padding:8px 10px;cursor:pointer}
.wb-app .wb-radio.on{border-color:var(--wb-accent);background:var(--wb-accent-soft)}
.wb-app .wb-radio .wb-rt{font-size:12.5px;font-weight:500}
.wb-app .wb-radio .wb-rs{font-size:11px;color:var(--wb-muted);margin-top:1px}
.wb-app .wb-modal-f{display:flex;justify-content:flex-end;gap:8px;padding:10px 16px 14px;border-top:1px solid var(--wb-border);margin-top:6px}
.wb-app .wb-modal-err{padding:0 16px 8px;color:var(--wb-red);font-size:12px}
.wb-app .wb-app-error{padding:8px 14px;background:var(--wb-red-soft);color:var(--wb-red);font-size:12.5px}
.wb-app .wb-toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:9px;background:var(--wb-ink);color:var(--wb-bg);font-size:12.5px;box-shadow:var(--wb-shadow);z-index:80}
.wb-app ::-webkit-scrollbar{width:8px;height:8px}
.wb-app ::-webkit-scrollbar-thumb{background:var(--wb-border-strong);border-radius:4px}
`;
