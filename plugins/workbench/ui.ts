// The workbench UI's presentational core (PR-6): pure view-models
// and element-descriptor components, plus the additive registration
// the web facet performs. Nothing here imports React, JSX, or the
// peer — `web.tsx` wraps these in real host components (held data,
// hooks, links) and `web-host.ts` resolves the real registry tokens
// and element factory. Headless tests drive the presentational
// functions directly with a descriptor factory and a fake env.
//
// Extension discipline (non-negotiable): this module registers ONLY
// additive places — a `CodingRailSections` body group, a
// `SessionParts` header item, declared commands, and one page hold
// for command handlers. It never registers, replaces, or wraps the
// rail's own view token, so `pi-roam-threads` (which replaces it)
// and this plugin coexist in the same sidebar.

import type {
  BotHeaderView,
  CognitionPanelView,
  WorkbenchSnapshot,
  WorkbenchWorkspaceGroup,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { workbenchPlugin } from "./plugin.ts";
import type { ElementFactory } from "./web-host.ts";

/** The environment a presentational component renders against (host-wired in `web.tsx`). */
export interface UiEnv {
  /** Element factory (host React's `createElement`, or descriptors headlessly). */
  h: ElementFactory;
  /** Open a Pi Roam session by id (sidebar click-to-navigate). */
  onOpenSession?: ((sessionId: string) => void) | undefined;
  /** The header's rollover button: request a deferred new segment for this Bot session. */
  onRollover?: ((sessionId: string) => void) | undefined;
  /** Conventions editor draft changed (controlled textarea state). */
  onConventionsDraft?: ((botId: string, content: string) => void) | undefined;
  /** Conventions editor save: persist the user's verbatim text through the UI bridge. */
  onSaveConventions?: ((botId: string, content: string) => void | Promise<void>) | undefined;
  /** A history version was picked for diffing in the cognition panel. */
  onSelectHistory?: ((botId: string, historyName: string) => void) | undefined;
  /** One-click cognition rollback to a history version. */
  onRollbackCognition?: ((botId: string, historyName: string) => void | Promise<void>) | undefined;
  /** Command palette: "新建工作区 / 新建 Bot" fired. */
  onCommandNewWorkspaceBot?: (() => void) | undefined;
  /** Command palette: "编辑约定" fired. */
  onCommandEditConventions?: (() => void) | undefined;
  /** Command palette: "换新段" fired for a session (mounted by the header wrapper). */
  onCommandRollover?: ((sessionId: string) => void) | undefined;
}

// ---------------------------------------------------------------------------
// View-models (pure)
// ---------------------------------------------------------------------------

/**
 * Group a snapshot for the sidebar: workspaces and their Bots sorted
 * by name (stable, testable), executions kept in snapshot order
 * (newest first from the server). The server already groups; this is
 * the single place the ordering rule lives.
 */
export function groupWorkbenchSnapshot(snapshot: WorkbenchSnapshot): WorkbenchWorkspaceGroup[] {
  return snapshot.workspaces
    .map((group) => ({
      workspace: group.workspace,
      bots: [...group.bots].sort((a, b) => a.bot.name.localeCompare(b.bot.name)),
    }))
    .sort((a, b) => a.workspace.name.localeCompare(b.workspace.name));
}

/** The header view-model: shown only for a resolved Bot session (`header` present). */
export interface BotHeaderModel {
  visible: boolean;
  part: number | null;
  epoch: number | null;
  usageLabel: string;
  pendingRollover: boolean;
}

/** Reduce a header (or its absence) to what the header item draws. Non-Bot sessions render nothing. */
export function botHeaderModel(header: BotHeaderView | null | undefined): BotHeaderModel {
  if (!header) {
    return { visible: false, part: null, epoch: null, usageLabel: "", pendingRollover: false };
  }
  const usage =
    header.contextTokens === null
      ? messages.zh.contextUnknown
      : header.percent !== null
        ? `${header.contextTokens} / ${header.usableTokens} tokens (${header.percent}%)`
        : `${header.contextTokens} tokens`;
  return {
    visible: true,
    part: header.part,
    epoch: header.epoch,
    usageLabel: usage,
    pendingRollover: header.pendingRollover,
  };
}

// ---------------------------------------------------------------------------
// Line diff (cognition panel)
// ---------------------------------------------------------------------------

/** One line of a version diff: unchanged, added in the new text, or deleted from the old. */
export interface DiffLine {
  readonly kind: "same" | "add" | "delete";
  readonly text: string;
}

/**
 * Line-level diff (longest-common-subsequence) of two texts: `same`
 * lines in order, `delete` for lines only in `oldText`, `add` for
 * lines only in `newText`. Cognition files are budget-capped
 * (~1500 tokens), so the exact DP is comfortably small.
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      const row = dp[i];
      const next = dp[i + 1];
      if (row === undefined || next === undefined) continue;
      row[j] = a[i] === b[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] ?? "" });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      out.push({ kind: "delete", text: a[i] ?? "" });
      i += 1;
    } else {
      out.push({ kind: "add", text: b[j] ?? "" });
      j += 1;
    }
  }
  while (i < a.length) {
    out.push({ kind: "delete", text: a[i] ?? "" });
    i += 1;
  }
  while (j < b.length) {
    out.push({ kind: "add", text: b[j] ?? "" });
    j += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Presentational components: (props, env) => element | null
// ---------------------------------------------------------------------------

/** The sidebar section's props: the snapshot it groups (host-fetched in `web.tsx`). */
export interface WorkbenchRailSectionProps {
  readonly snapshot?: WorkbenchSnapshot | null | undefined;
}

/**
 * Sidebar body group (`CodingRailSections`): per registered
 * workspace, its resident Bots (part/epoch or "no session yet",
 * click-to-open) and their recent execution Agent sessions with
 * live statuses. Renders nothing until a snapshot is available.
 */
export function WorkbenchRailSection(
  props: WorkbenchRailSectionProps,
  env: UiEnv,
): unknown {
  if (!props.snapshot) return null;
  const { h } = env;
  const groups = groupWorkbenchSnapshot(props.snapshot).map((group) => {
    const bots = group.bots.map((view) => {
      const sessionId = view.bot.sessionId;
      const status = view.session
        ? `${messages.zh.part} ${view.session.part} · ${messages.zh.epoch} ${view.session.epoch}`
        : messages.zh.noBotSession;
      const executions = view.executions.map((exec) =>
        h(
          "div",
          {
            "data-workbench-exec": exec.execId,
            "data-exec-status": exec.status,
            "data-exec-session": exec.execSession ?? "",
          },
          `${exec.role} · ${exec.status}`,
        ),
      );
      return h(
        "div",
        { "data-workbench-bot": view.bot.botId, key: view.bot.botId },
        h(
          "button",
          {
            type: "button",
            "data-open-session": sessionId ?? "",
            disabled: sessionId === null,
            onClick: () => {
              if (sessionId !== null) env.onOpenSession?.(sessionId);
            },
          },
          `${view.bot.name} — ${status}`,
        ),
        ...executions,
      );
    });
    return h(
      "section",
      { "data-workbench-workspace": group.workspace.workspaceId, key: group.workspace.workspaceId },
      h("h3", null, group.workspace.name),
      ...bots,
    );
  });
  return h("div", { "data-workbench-section": workbenchPlugin.id("rail-section") }, ...groups);
}

/** The Bot session header's props: the session shown, and its header data when it is a Bot's. */
export interface BotSessionHeaderProps {
  readonly session: string;
  readonly conversation?: string | undefined;
  readonly header?: BotHeaderView | null | undefined;
}

/**
 * Session header item (`SessionParts` header slot): current segment
 * `part`, `epoch`, context usage, and the "换新段" button. Renders
 * ONLY on registered Bot sessions — `header` is resolved (or null)
 * by the host wrapper through `botHeader(sessionId)`, so every other
 * session gets `null` here.
 */
export function BotSessionHeader(props: BotSessionHeaderProps, env: UiEnv): unknown {
  const model = botHeaderModel(props.header);
  if (!model.visible || !props.header) return null;
  const { h } = env;
  const children: unknown[] = [
    h(
      "span",
      { "data-bot-header-part": "" },
      `${messages.zh.part} ${model.part} · ${messages.zh.epoch} ${model.epoch}`,
    ),
    h("span", { "data-bot-header-usage": "" }, model.usageLabel),
  ];
  if (model.pendingRollover) {
    children.push(h("span", { "data-bot-header-pending": "" }, messages.zh.pendingRolloverNote));
  }
  children.push(
    h(
      "button",
      {
        type: "button",
        "data-bot-rollover-button": "",
        onClick: () => env.onRollover?.(props.header?.sessionId ?? props.session),
      },
      messages.zh.rolloverButton,
    ),
  );
  return h("span", { "data-bot-header": props.header.botId }, ...children);
}

/** The conventions panel's props: the Bot, its saved text, and the editor draft when editing. */
export interface ConventionsPanelProps {
  readonly botId: string;
  readonly content: string;
  readonly draft?: string | undefined;
}

/**
 * Conventions panel: the user's verbatim `conventions.md` in an
 * editor, saveable only through the UI bridge (`onSaveConventions`
 * is wired by the host wrapper to `saveConventions`). There is no
 * model-side path to this component's save.
 */
export function ConventionsPanel(props: ConventionsPanelProps, env: UiEnv): unknown {
  const { h } = env;
  const value = props.draft ?? props.content;
  return h(
    "section",
    { "data-conventions-panel": props.botId },
    h("h3", null, messages.zh.conventionsTitle),
    h("textarea", {
      "data-conventions-editor": "",
      value,
      onChange: (event: { target?: { value?: unknown } } | undefined) =>
        env.onConventionsDraft?.(props.botId, typeof event?.target?.value === "string" ? event.target.value : ""),
    }),
    h(
      "button",
      {
        type: "button",
        "data-conventions-save": "",
        onClick: () => void env.onSaveConventions?.(props.botId, value),
      },
      messages.zh.save,
    ),
  );
}

/** The cognition panel's props: the panel data, and the history version picked for diffing. */
export interface CognitionPanelProps {
  readonly panel?: CognitionPanelView | null | undefined;
  readonly selectedHistoryName?: string | undefined;
}

/**
 * Cognition panel: current `cognition.md`, the newest history
 * versions (at most 5) each with a one-click rollback, a line diff
 * of the picked version against current, and the pending
 * verification items from `pending_checks.json`, shown plainly.
 */
export function CognitionPanel(props: CognitionPanelProps, env: UiEnv): unknown {
  if (!props.panel) return null;
  const { h } = env;
  const { panel } = props;
  const history = panel.history.map((entry) =>
    h(
      "div",
      { "data-cognition-history": entry.name, key: entry.name },
      h(
        "button",
        {
          type: "button",
          "data-cognition-select-history": entry.name,
          onClick: () => env.onSelectHistory?.(panel.botId, entry.name),
        },
        entry.name,
      ),
      h(
        "button",
        {
          type: "button",
          "data-cognition-rollback": entry.name,
          onClick: () => void env.onRollbackCognition?.(panel.botId, entry.name),
        },
        messages.zh.rollback,
      ),
    ),
  );
  const selected = panel.history.find((entry) => entry.name === props.selectedHistoryName);
  const diff =
    selected === undefined
      ? null
      : h(
          "div",
          { "data-cognition-diff": selected.name },
          ...diffLines(selected.content, panel.current).map((line) =>
            h("div", { "data-diff-line": line.kind }, `${line.kind === "add" ? "+ " : line.kind === "delete" ? "- " : "  "}${line.text}`),
          ),
        );
  const pending = panel.pendingChecks.map((check) =>
    h(
      "div",
      { "data-pending-check": check.id, key: check.id },
      h("div", null, check.conventionExcerpt),
      h("div", null, check.suspicion),
      h("div", null, check.status),
    ),
  );
  return h(
    "section",
    { "data-cognition-panel": panel.botId },
    h("h3", null, messages.zh.cognitionTitle),
    h("pre", { "data-cognition-current": "" }, panel.current),
    h("h4", null, messages.zh.pendingChecksTitle),
    ...(pending.length > 0 ? pending : [h("p", { "data-pending-checks-empty": "" }, "(none)")]),
    h("h4", null, "history"),
    ...(history.length > 0 ? history : [h("p", { "data-cognition-history-empty": "" }, messages.zh.noHistory)]),
    ...(diff === null ? [] : [diff]),
  );
}

// ---------------------------------------------------------------------------
// Command palette definitions + handlers
// ---------------------------------------------------------------------------

/** One palette command as `ui.ts` defines it; registration attaches the host title. */
export interface WorkbenchCommandDef {
  readonly id: string;
  readonly titleKey: keyof typeof messages.en;
  /** Fallback (headless) title: the Chinese string the requirements name. */
  readonly fallbackTitle: string;
}

/** The three palette commands PR-6 registers, in palette order. */
export const WORKBENCH_COMMANDS: readonly WorkbenchCommandDef[] = [
  { id: workbenchPlugin.id("new-workspace-bot"), titleKey: "newWorkspaceBot", fallbackTitle: messages.zh.newWorkspaceBot },
  { id: workbenchPlugin.id("edit-conventions"), titleKey: "editConventions", fallbackTitle: messages.zh.editConventions },
  { id: workbenchPlugin.id("rollover"), titleKey: "rollover", fallbackTitle: messages.zh.rollover },
] as const;

/** The command objects registration declares (host title when the peer resolved one). */
export function workbenchCommandObjects(titleFor: (key: keyof typeof messages.en) => unknown): unknown[] {
  return WORKBENCH_COMMANDS.map((def) => ({ id: def.id, title: titleFor(def.titleKey) }));
}

/**
 * The palette handlers' logic, shared by the host wrappers that
 * mount them (`useCommand` in `web.tsx`): each fires its env
 * callback. `rollover` is session-scoped and mounted by the header
 * wrapper, which knows its session; the other two are page-level.
 */
export function workbenchCommandHandlers(env: UiEnv): {
  newWorkspaceBot: () => void;
  editConventions: () => void;
  rollover: (sessionId: string) => void;
} {
  return {
    newWorkspaceBot: () => env.onCommandNewWorkspaceBot?.(),
    editConventions: () => env.onCommandEditConventions?.(),
    rollover: (sessionId: string) => env.onCommandRollover?.(sessionId),
  };
}

// ---------------------------------------------------------------------------
// Registration (additive only — never the rail's own view)
// ---------------------------------------------------------------------------

/** What registration needs from the host: tokens, registrars, and the wrapper components. */
export interface WorkbenchWebRegistrationDeps {
  /** `CodingRailSections` registry token (real peer or fallback). */
  CodingRailSections: unknown;
  /** `SessionParts` registry token (real peer or fallback). */
  SessionParts: unknown;
  /** Declares one command on the page (peer `command()` or fallback contribution). */
  commandFn: (self: { contribute(token: unknown, value: unknown): void }, cmd: unknown) => void;
  /** Mounts one page-life component (peer `pageHold()` or fallback contribution). */
  pageHoldFn: (self: { contribute(token: unknown, value: unknown): void }, component: unknown) => void;
  /** Section/command title for a message key (peer `MessageData` or fallback string). */
  titleFor: (key: keyof typeof messages.en) => unknown;
  /** Rail section component as this plugin's host draws it. */
  railSectionComponent: unknown;
  /** Session header component as this plugin's host draws it. */
  botHeaderComponent: unknown;
  /** Page-hold component mounting the page-level command handlers. */
  commandHoldComponent: unknown;
  /** Body-group order: after the coding app's Places (50), before later groups. */
  order?: number | undefined;
}

/** The ids `registerWorkbenchWeb` declared, for callers/tests that audit registration. */
export interface WorkbenchWebRegistration {
  readonly railSectionPart: string;
  readonly botHeaderPart: string;
  readonly commandIds: readonly string[];
}

/**
 * Register the workbench UI from the web facet: sidebar body group,
 * Bot session header item, the three palette commands, and the
 * page-hold command handlers. Additive only by construction — the
 * deps carry no rail-view token and this function contributes to no
 * component-registry, so it cannot replace the sidebar another
 * plugin owns.
 */
export function registerWorkbenchWeb(
  self: { contribute(token: unknown, value: unknown): void },
  deps: WorkbenchWebRegistrationDeps,
): WorkbenchWebRegistration {
  const railSectionPart = workbenchPlugin.id("rail-section");
  const botHeaderPart = workbenchPlugin.id("bot-header");
  self.contribute(deps.CodingRailSections, [
    {
      slot: "body",
      part: railSectionPart,
      title: deps.titleFor("workbenchSection"),
      order: deps.order ?? 60,
      component: deps.railSectionComponent,
    },
  ]);
  self.contribute(deps.SessionParts, [
    { slot: "header", part: botHeaderPart, component: deps.botHeaderComponent },
  ]);
  for (const cmd of workbenchCommandObjects(deps.titleFor)) {
    deps.commandFn(self, cmd);
  }
  deps.pageHoldFn(self, deps.commandHoldComponent);
  return {
    railSectionPart,
    botHeaderPart,
    commandIds: WORKBENCH_COMMANDS.map((def) => def.id),
  };
}
