// The workbench UI's presentational core (PR-6): pure view-models
// and element-descriptor components, plus the additive registration
// the web facet performs. Nothing here imports React, JSX, or the
// peer — `web.tsx` wraps these in real host components (held data,
// hooks, links) and `web-host.ts` resolves the real registry tokens
// and element factory. Headless tests drive the presentational
// functions directly with a descriptor factory and a fake env.
//
// Extension discipline (non-negotiable): this module registers ONLY
// additive places — a `CodingRailSections` body group, `SessionParts`
// items (header for `placed` hosts, side entry for the Coding App,
// which never renders the header), one `ComposerParts` badge,
// declared commands, and one page hold for command handlers. It
// never registers, replaces, or wraps the rail's own view token, so
// `pi-roam-threads` (which replaces it) and this plugin coexist in
// the same sidebar.

import type {
  BotHeaderView,
  CognitionPanelView,
  ConventionLayer,
  CreateWorkspaceBotInput,
  EventRecord,
  LayeredConventionsView,
  PendingCheck,
  ReflectionStatusView,
  WorkbenchSnapshot,
  WorkbenchWorkspaceGroup,
} from "./contract.ts";
import { episodeKindLabel, formatReflectionReason, messages, resolveWorkbenchLocale, rolloverReasonLabel, type MessageLocale } from "./messages.ts";

export type { MessageLocale } from "./messages.ts";
export { episodeKindLabel, formatReflectionReason };
export { resolveWorkbenchLocale } from "./messages.ts";
import { workbenchPlugin } from "./plugin.ts";
import type { ElementFactory } from "./web-host.ts";

// ---------------------------------------------------------------------------
// Create-workspace/Bot form model (pure): values, auto-slug state,
// validation, and the bridge input. Shared by the sidebar inline form
// and the command-palette modal form — one model, two hosts.
// ---------------------------------------------------------------------------

/** The creation form's field values, as typed (untrimmed; validation trims). */
export interface CreateWorkspaceBotFormValues {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly workspaceDir: string;
  readonly botId: string;
  readonly botName: string;
  /** Optional new Bot profile (who it is / what it is responsible for); empty/absent means no profile. */
  readonly botProfile?: string | undefined;
  /** Optional Bot main model; empty means the session defaults. */
  readonly model: string;
}

export type CreateWorkspaceBotField = keyof CreateWorkspaceBotFormValues;

/** Form state: values plus which ID fields the user has edited by hand. */
export interface CreateWorkspaceBotFormState {
  readonly values: CreateWorkspaceBotFormValues;
  /** Once true, the workspace ID no longer auto-follows the workspace name. */
  readonly workspaceIdTouched: boolean;
  /** Once true, the Bot ID no longer auto-follows the Bot name. */
  readonly botIdTouched: boolean;
}

/** A fresh, empty creation form (no field touched). */
export function initialCreateWorkspaceBotFormState(): CreateWorkspaceBotFormState {
  return {
    values: { workspaceId: "", workspaceName: "", workspaceDir: "", botId: "", botName: "", botProfile: "", model: "" },
    workspaceIdTouched: false,
    botIdTouched: false,
  };
}

/**
 * The registry slug for a display name: lowercase, runs of non
 * `[a-z0-9]` collapse to one `-`, edges trimmed — the store's safe-id
 * shape (`^[a-z0-9][a-z0-9_-]{0,63}$`). A name with no ASCII letters or
 * digits (e.g. pure Chinese) slugs to `""`: the user types the ID.
 */
export function slugifyWorkbenchId(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug;
}

/**
 * The next form state after one field edit. Auto-slug: editing a name
 * rewrites its ID from the slug until the user edits that ID field by
 * hand; a hand edit (even clearing it) stops the following for good.
 */
export function nextCreateWorkspaceBotFormState(
  state: CreateWorkspaceBotFormState,
  field: CreateWorkspaceBotField,
  value: string,
): CreateWorkspaceBotFormState {
  const values = { ...state.values, [field]: value };
  let { workspaceIdTouched, botIdTouched } = state;
  if (field === "workspaceId") {
    workspaceIdTouched = true;
  } else if (field === "workspaceName" && !workspaceIdTouched) {
    values.workspaceId = slugifyWorkbenchId(value);
  } else if (field === "botId") {
    botIdTouched = true;
  } else if (field === "botName" && !botIdTouched) {
    values.botId = slugifyWorkbenchId(value);
  }
  return { values, workspaceIdTouched, botIdTouched };
}

const SAFE_FORM_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Client-side validation mirroring the server store's rules (safe-slug
 * ids, non-empty names, a directory): the first problem as a message
 * in the active locale, or `null` when the values may be submitted.
 * RPC errors are surfaced separately by the wrappers.
 */
export function validateCreateWorkspaceBotForm(
  values: CreateWorkspaceBotFormValues,
  locale?: string | null | undefined,
): string | null {
  const m = messages[resolveWorkbenchLocale(locale)];
  if (values.workspaceName.trim().length === 0) return m.workspaceNameRequired;
  const dir = values.workspaceDir.trim();
  if (dir.length === 0) return m.workspaceDirRequired;
  if (!dir.startsWith("/") && dir !== "~" && !dir.startsWith("~/")) return m.workspaceDirAbsolute;
  if (values.workspaceId.trim().length === 0) return m.workspaceIdRequired;
  if (!SAFE_FORM_ID.test(values.workspaceId.trim())) return m.workspaceIdInvalid;
  if (values.botName.trim().length === 0) return m.botNameRequired;
  if (values.botId.trim().length === 0) return m.botIdRequired;
  if (!SAFE_FORM_ID.test(values.botId.trim())) return m.botIdInvalid;
  return null;
}

/** The `createWorkspaceBot` bridge input for validated form values (trimmed; empty model omitted). */
export function createWorkspaceBotInputFromValues(values: CreateWorkspaceBotFormValues): CreateWorkspaceBotInput {
  const workspaceId = values.workspaceId.trim();
  const model = values.model.trim();
  return {
    workspace: {
      workspaceId,
      name: values.workspaceName.trim() || workspaceId,
      dir: values.workspaceDir.trim(),
    },
    bot: {
      botId: values.botId.trim(),
      name: values.botName.trim() || values.botId.trim(),
      workspaceId,
      ...(values.botProfile && values.botProfile.trim().length > 0 ? { role: values.botProfile.trim() } : {}),
      ...(model.length > 0 ? { mainModel: model } : {}),
    },
  };
}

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
  /** Layered conventions editor: selected layer changed (global/workspace/bot). */
  onConventionLayer?: ((botId: string, layer: ConventionLayer) => void) | undefined;
  /** Layered conventions editor save: persist one layer's verbatim text through the UI bridge. */
  onSaveLayerConventions?: ((botId: string, layer: ConventionLayer, content: string) => void | Promise<void>) | undefined;
  /** Profile editor draft edited: name and/or profile (controlled inputs). */
  onBotProfileDraft?: ((botId: string, patch: { name?: string; profile?: string }) => void) | undefined;
  /** Profile editor save: persist this Bot's name/profile only (never conventions). */
  onSaveBotProfile?: ((botId: string, input: { name?: string; profile?: string }) => void | Promise<void>) | undefined;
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
  /** Sidebar: the "+ 新建工作区 / 新建 Bot" button toggles the inline creation form. */
  onToggleCreateWorkspaceBot?: (() => void) | undefined;
  /** Creation form field edited (controlled input; the wrapper applies auto-slug). */
  onCreateWorkspaceBotField?: ((field: CreateWorkspaceBotField, value: string) => void) | undefined;
  /** Creation form submitted with its current values (the wrapper validates + calls the bridge). */
  onSubmitCreateWorkspaceBot?: ((values: CreateWorkspaceBotFormValues) => void) | undefined;
  /** Creation form dismissed (modal backdrop/×/取消, or the inline form's cancel). */
  onCloseCreateWorkspaceBot?: (() => void) | undefined;
  /** Conventions panel collapse/expand toggle. */
  onToggleConventionsPanel?: ((botId: string) => void) | undefined;
  /** Cognition panel collapse/expand toggle. */
  onToggleCognitionPanel?: ((botId: string) => void) | undefined;
  /** PR-12: cognition editor draft edited (controlled textarea state). */
  onCognitionDraft?: ((botId: string, content: string) => void) | undefined;
  /** PR-12: manual cognition save (archives the replaced version). */
  onSaveCognition?: ((botId: string, content: string) => void | Promise<void>) | undefined;
  /** PR-12: pending-check draft edited (target layer and/or convention text). */
  onPendingDraft?:
    | ((botId: string, checkId: string, patch: { layer?: ConventionLayer; text?: string }) => void)
    | undefined;
  /** PR-12: approve one pending check in the UI (appends a proposal to its layer). */
  onApprovePendingCheck?:
    | ((botId: string, checkId: string, layer: ConventionLayer, text: string) => void | Promise<void>)
    | undefined;
  /** PR-12: dismiss one pending check in the UI (no conventions file is touched). */
  onDismissPendingCheck?: ((botId: string, checkId: string) => void | Promise<void>) | undefined;
  /** PR-12: expand/collapse one episode in the timeline (raw events load on expand). */
  onExpandEpisode?: ((botId: string, episodeId: number) => void) | undefined;
  /** PR-12: manual reflection trigger (“立即整理”). */
  onRequestReflection?: ((botId: string) => void | Promise<void>) | undefined;
  /**
   * Active UI locale (`"en"`/`"zh"`): every string a component renders
   * follows it, matching Pi Roam's `Translations` title language (no
   * mixed EN/ZH body copy). Absent → browser-detected.
   */
  locale?: MessageLocale | undefined;
  /**
   * A Bot with no bound session (`sessionId === null`) was clicked:
   * initialize its session through the UI bridge
   * (`ensureBotSession`), then open the newly bound session (or show
   * the failure). Such Bots are never permanently disabled.
   */
  onEnsureBotSession?: ((botId: string) => void) | undefined;
  /**
   * The composer badge was pressed: open this Bot session's memory
   * side panel (the wrapper resolves `useSessionSide().open(token)`;
   * with no session side available the press is a safe no-op).
   */
  onComposerPress?: ((sessionId: string) => void) | undefined;
}

/** The locale one component renders in: explicit prop > env > browser-detected. */
export function workbenchUiLocale(env: UiEnv, explicit?: string | null | undefined): MessageLocale {
  return resolveWorkbenchLocale(explicit ?? env.locale);
}

// Inline styles (no stylesheet in this facet): one cohesive set for the
// sidebar group, the creation forms, and the memory panels, over the
// host page's own colors (translucent neutrals read on any theme).

const railSectionStyle = { padding: "4px 2px" } as const;
const emptyStateStyle = {
  padding: "10px 12px",
  margin: "4px 0 8px",
  border: "1px dashed rgba(127,127,127,0.5)",
  borderRadius: 8,
  fontSize: 13,
  opacity: 0.85,
} as const;
const createToggleStyle = {
  marginTop: 8,
  padding: "6px 12px",
  borderRadius: 8,
  border: "1px solid rgba(127,127,127,0.45)",
  background: "rgba(127,127,127,0.12)",
  cursor: "pointer",
  fontSize: 13,
} as const;
const formStyle = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  marginTop: 8,
  padding: 12,
  border: "1px solid rgba(127,127,127,0.4)",
  borderRadius: 10,
  background: "rgba(127,127,127,0.07)",
} as const;
const fieldStyle = { display: "flex", flexDirection: "column" as const, gap: 3, fontSize: 12 } as const;
const inputStyle = {
  width: "100%",
  boxSizing: "border-box" as const,
  padding: "6px 8px",
  borderRadius: 6,
  border: "1px solid rgba(127,127,127,0.45)",
  background: "transparent",
  color: "inherit",
  fontSize: 13,
} as const;
const primaryButtonStyle = {
  padding: "6px 14px",
  borderRadius: 8,
  border: "1px solid rgba(127,127,127,0.5)",
  background: "rgba(127,127,127,0.18)",
  cursor: "pointer",
  fontSize: 13,
} as const;
const secondaryButtonStyle = {
  padding: "6px 14px",
  borderRadius: 8,
  border: "1px solid rgba(127,127,127,0.4)",
  background: "transparent",
  cursor: "pointer",
  fontSize: 13,
} as const;
const panelStyle = {
  border: "1px solid rgba(127,127,127,0.35)",
  borderRadius: 10,
  padding: "8px 10px",
  margin: "8px 0",
  background: "rgba(127,127,127,0.06)",
} as const;
const panelToggleStyle = {
  display: "block",
  width: "100%",
  textAlign: "left" as const,
  padding: "2px 0",
  border: "none",
  background: "transparent",
  color: "inherit",
  cursor: "pointer",
  fontSize: 13,
  fontWeight: 600,
} as const;
const modalOverlayStyle = {
  position: "fixed",
  inset: 0,
  zIndex: 1000,
  background: "rgba(0,0,0,0.5)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
} as const;
const modalCardStyle = {
  width: "min(480px, calc(100vw - 32px))",
  maxHeight: "calc(100vh - 48px)",
  overflowY: "auto" as const,
  borderRadius: 12,
  border: "1px solid var(--semantic-color-border-secondary, rgba(127,127,127,0.45))",
  background: "var(--semantic-color-background-canvas, #1e1e1e)",
  padding: 16,
  boxShadow: "0 12px 40px rgba(0,0,0,0.35)",
} as const;
const modalHeaderStyle = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  marginBottom: 4,
} as const;
const closeButtonStyle = {
  border: "none",
  background: "transparent",
  color: "inherit",
  cursor: "pointer",
  fontSize: 18,
  lineHeight: 1,
  padding: "2px 6px",
} as const;

/** One controlled form field's event value (the conventions textarea's rule). */
function fieldEventValue(event: { target?: { value?: unknown } } | undefined): string {
  return typeof event?.target?.value === "string" ? event.target.value : "";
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
      agentSessions: [...(group.agentSessions ?? [])],
    }))
    .sort((a, b) => a.workspace.name.localeCompare(b.workspace.name));
}

/**
 * Display name for a provider-qualified model string: a provider-UUID
 * prefix (`<uuid>/<provider>/<model>`) is stripped to the tail
 * (`workbuddy/hy4.1-flash`), other strings pass through unchanged,
 * and empty/nullish input yields `null` (callers fall back to `(none)`).
 */
export function formatModelDisplay(raw: string | null | undefined): string | null {
  if (raw == null || raw.length === 0) return null;
  const match = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(.+)$/i.exec(raw);
  return match !== null ? (match[1] ?? raw) : raw;
}

/** Compact token count for occupancy labels: `999`, `28K`, `1.2M`. */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}K`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** The header view-model: shown only for a resolved Bot session (`header` present). */
export interface BotHeaderModel {
  visible: boolean;
  part: number | null;
  epoch: number | null;
  usageLabel: string;
  pendingRollover: boolean;
  /** Bot sessions are always steward-managed (auto compaction off, PR-13). */
  stewardManaged: boolean;
  pendingCompaction: boolean;
  /** Structured reason code from the header (QA Round 3 P2), or null. */
  lastRolloverReason: string | null;
  /** Localized reason label for the current locale ("" when no code). */
  lastRolloverLabel: string;
  /** Effective session model `provider/model` (PR #15), or null when unknown. */
  effectiveModel: string | null;
}

/** Reduce a header (or its absence) to what the header item draws. Non-Bot sessions render nothing. */
export function botHeaderModel(
  header: BotHeaderView | null | undefined,
  locale?: string | null | undefined,
): BotHeaderModel {
  if (!header) {
    return {
      visible: false,
      part: null,
      epoch: null,
      usageLabel: "",
      pendingRollover: false,
      stewardManaged: false,
      pendingCompaction: false,
      lastRolloverReason: null,
      lastRolloverLabel: "",
      effectiveModel: null,
    };
  }
  const denominator = header.windowTokens ?? header.usableTokens ?? header.contextTokens;
  const usage =
    header.contextTokens === null
      ? messages[resolveWorkbenchLocale(locale)].contextUnknown
      : header.percent !== null && denominator !== null
        ? `${header.percent}% · ${formatTokenCount(header.contextTokens)} / ${formatTokenCount(denominator)}`
        : `${header.contextTokens} tokens`;
  return {
    visible: true,
    part: header.part,
    epoch: header.epoch,
    usageLabel: usage,
    pendingRollover: header.pendingRollover,
    stewardManaged: true,
    pendingCompaction: header.pendingCompaction ?? false,
    lastRolloverReason: header.lastRolloverReason ?? null,
    lastRolloverLabel: rolloverReasonLabel(header.lastRolloverReason ?? null, locale),
    effectiveModel: header.effectiveModel ?? null,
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

/** The creation form's props: its current values (controlled; the wrapper owns state). */
export interface CreateWorkspaceBotFormProps {
  readonly values?: CreateWorkspaceBotFormValues | undefined;
  /** Explicit UI locale for this render (overrides `env.locale`/browser detection). */
  readonly locale?: MessageLocale | undefined;
}

/**
 * The shared "新建工作区 / 新建 Bot" creation form: labeled,
 * controlled fields for workspace name/dir/ID, Bot name/ID, and an
 * optional model. IDs auto-slug from the names (the wrapper's
 * `nextCreateWorkspaceBotFormState`) until edited by hand. Submit
 * hands the current values to `onSubmitCreateWorkspaceBot`; the
 * wrapper validates, calls the bridge, and shows errors inline.
 */
export function CreateWorkspaceBotForm(props: CreateWorkspaceBotFormProps, env: UiEnv): unknown {
  const { h } = env;
  const m = messages[workbenchUiLocale(env, props.locale)];
  const values = props.values ?? initialCreateWorkspaceBotFormState().values;
  const field = (
    label: string,
    dataAttribute: string,
    fieldKey: CreateWorkspaceBotField,
    placeholder: string,
  ): unknown =>
    h(
      "label",
      { style: fieldStyle, "data-create-field": fieldKey },
      label,
      h("input", {
        style: inputStyle,
        [dataAttribute]: "",
        name: fieldKey,
        placeholder,
        value: values[fieldKey],
        onChange: (event: { target?: { value?: unknown } } | undefined) =>
          env.onCreateWorkspaceBotField?.(fieldKey, fieldEventValue(event)),
      }),
    );
  return h(
    "form",
    { "data-workbench-create": "", style: formStyle },
    field(m.workspaceName, "data-create-workspace-name", "workspaceName", m.workspaceName),
    field(m.workspaceDir, "data-create-workspace-dir", "workspaceDir", "/path/to/project"),
    field(m.workspaceId, "data-create-workspace-id", "workspaceId", m.workspaceId),
    field(m.botName, "data-create-bot-name", "botName", m.botName),
    field(m.botId, "data-create-bot-id", "botId", m.botId),
    h(
      "label",
      { style: fieldStyle, "data-create-field": "botProfile" },
      m.botProfile,
      h("textarea", {
        style: { ...inputStyle, minHeight: 56, resize: "vertical" as const },
        "data-create-bot-profile": "",
        name: "botProfile",
        rows: 3,
        placeholder: m.botProfileHint,
        value: values.botProfile ?? "",
        onChange: (event: { target?: { value?: unknown } } | undefined) =>
          env.onCreateWorkspaceBotField?.("botProfile", fieldEventValue(event)),
      }),
      h("span", { style: { fontSize: 11, opacity: 0.75 } }, m.botProfileHint),
    ),
    field(m.botModel, "data-create-model", "model", m.botModel),
    h(
      "div",
      { style: { display: "flex", gap: 8, marginTop: 4 } },
      h(
        "button",
        {
          type: "button",
          style: primaryButtonStyle,
          "data-create-submit": "",
          onClick: () => env.onSubmitCreateWorkspaceBot?.(values),
        },
        m.create,
      ),
      ...(env.onCloseCreateWorkspaceBot === undefined
        ? []
        : [
            h(
              "button",
              {
                type: "button",
                style: secondaryButtonStyle,
                "data-create-cancel": "",
                onClick: () => env.onCloseCreateWorkspaceBot?.(),
              },
              m.cancel,
            ),
          ]),
    ),
  );
}

/**
 * The Cmd+K creation form as a centered modal: a fixed, full-viewport
 * semi-transparent backdrop (clicking it dismisses) holding a styled
 * card — header title, a `×` close button, and the shared form — so
 * the form floats above the page, clearly visible, never obscured.
 */
/** The modal's props: the form's, plus the inline validation/RPC error line. */
export interface CreateWorkspaceBotModalProps extends CreateWorkspaceBotFormProps {
  readonly error?: string | null | undefined;
}

export function CreateWorkspaceBotModal(props: CreateWorkspaceBotModalProps, env: UiEnv): unknown {
  const { h } = env;
  const m = messages[workbenchUiLocale(env, props.locale)];
  return h(
    "div",
    {
      "data-workbench-create-modal": "",
      style: modalOverlayStyle,
      onClick: (event: { target?: unknown; currentTarget?: unknown } | undefined) => {
        if (event !== undefined && event.target === event.currentTarget) env.onCloseCreateWorkspaceBot?.();
      },
    },
    h(
      "div",
      {
        "data-workbench-create-modal-card": "",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": m.newWorkspaceBot,
        style: modalCardStyle,
      },
      h(
        "div",
        { style: modalHeaderStyle },
        h("span", { style: { fontWeight: 600, fontSize: 15 } }, m.newWorkspaceBot),
        h(
          "button",
          {
            type: "button",
            style: closeButtonStyle,
            "data-create-close": "",
            "aria-label": m.close,
            title: m.close,
            onClick: () => env.onCloseCreateWorkspaceBot?.(),
          },
          "×",
        ),
      ),
      CreateWorkspaceBotForm(props, env),
      ...(props.error ? [h("span", { "data-workbench-error": "", style: { color: "#e5534b", fontSize: 13, display: "block", marginTop: 8 } }, props.error)] : []),
    ),
  );
}

/** The sidebar section's props: the snapshot it groups (host-fetched in `web.tsx`). */
export interface WorkbenchRailSectionProps {
  readonly snapshot?: WorkbenchSnapshot | null | undefined;
  /** Whether the inline creation form below the toggle button is expanded. */
  readonly createOpen?: boolean | undefined;
  /** The inline creation form's values (used when `createOpen`). */
  readonly createValues?: CreateWorkspaceBotFormValues | undefined;
  /** Explicit UI locale for this render (overrides `env.locale`/browser detection). */
  readonly locale?: MessageLocale | undefined;
}

/**
 * Sidebar body group (`CodingRailSections`): per registered
 * workspace, its resident Bots (part/epoch or "no session yet",
 * click-to-open) and their recent execution Agent sessions with
 * live statuses. With no workspaces it shows a friendly empty-state
 * guide instead of a blank group. A "+ 新建工作区 / 新建 Bot" button
 * always closes the section; it toggles the inline creation form
 * open/closed below it. Renders nothing until a snapshot is available.
 */
export function WorkbenchRailSection(
  props: WorkbenchRailSectionProps,
  env: UiEnv,
): unknown {
  if (!props.snapshot) return null;
  const { h } = env;
  const m = messages[workbenchUiLocale(env, props.locale)];
  const groups = groupWorkbenchSnapshot(props.snapshot).map((group) => {
    const bots = group.bots.map((view) => {
      const sessionId = view.bot.sessionId;
      const status = view.session
        ? `${m.part} ${view.session.part} · ${m.epoch} ${view.session.epoch}`
        : m.noBotSession;
      // PR #19: archived executions are hidden; named sub-agents show
      // `<display name> · <role> · <status>` with the exec id in `title`.
      const executions = view.executions
        .filter((exec) => exec.archivedAt == null)
        .map((exec) => {
          const displayName =
            typeof exec.name === "string" && exec.name.trim().length > 0 ? exec.name.trim() : exec.execId;
          return h(
            "div",
            {
              "data-workbench-exec": exec.execId,
              "data-exec-status": exec.status,
              "data-exec-session": exec.execSession ?? "",
              title: displayName === exec.execId ? exec.execId : `${displayName} · ${exec.execId}`,
              style: { fontSize: 12, opacity: 0.8, paddingLeft: 14 },
            },
            `${displayName} · ${exec.role} · ${exec.status}`,
          );
        });
      return h(
        "div",
        { "data-workbench-bot": view.bot.botId, key: view.bot.botId },
        h(
          "button",
          {
            type: "button",
            "data-open-session": sessionId ?? "",
            // An unbound Bot stays clickable: clicking initializes its
            // session (wrapper calls `ensureBotSession`, refreshes,
            // opens it) instead of a permanently disabled dead button.
            ...(sessionId === null
              ? {
                  "data-ensure-session": view.bot.botId,
                  "data-session-unbound": "",
                  title: m.initializeSession,
                }
              : {}),
            style: { padding: "3px 6px", border: "none", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 13 },
            onClick: () => {
              if (sessionId !== null) {
                env.onOpenSession?.(sessionId);
              } else {
                env.onEnsureBotSession?.(view.bot.botId);
              }
            },
          },
          `${view.bot.name} — ${status}`,
        ),
        ...executions,
      );
    });
    return h(
      "section",
      { "data-workbench-workspace": group.workspace.workspaceId, key: group.workspace.workspaceId, style: { marginTop: 6 } },
      h("h3", { style: { margin: "6px 0 2px", fontSize: 13 } }, group.workspace.name),
      ...bots,
    );
  });
  const children: unknown[] = [...groups];
  if (groups.length === 0) {
    children.push(
      h("div", { "data-workbench-empty": "", style: emptyStateStyle }, m.emptyWorkspaces),
    );
  }
  children.push(
    h(
      "button",
      {
        type: "button",
        style: createToggleStyle,
        "data-workbench-create-toggle": "",
        "data-create-toggle": "",
        "aria-expanded": props.createOpen ?? false,
        onClick: () => env.onToggleCreateWorkspaceBot?.(),
      },
      `+ ${m.newWorkspaceBot}`,
    ),
  );
  if (props.createOpen) {
    children.push(CreateWorkspaceBotForm({ values: props.createValues }, env));
  }
  return h(
    "div",
    { "data-workbench-section": workbenchPlugin.id("rail-section"), style: railSectionStyle },
    ...children,
  );
}

/** The Bot session header's props: the session shown, and its header data when it is a Bot's. */
export interface BotSessionHeaderProps {
  readonly session: string;
  readonly conversation?: string | undefined;
  readonly header?: BotHeaderView | null | undefined;
  /** Explicit UI locale for this render (overrides `env.locale`/browser detection). */
  readonly locale?: MessageLocale | undefined;
}

/**
 * Session header item (`SessionParts` header slot): current segment
 * `part`, `epoch`, context usage, and the "换新段" button. Renders
 * ONLY on registered Bot sessions — `header` is resolved (or null)
 * by the host wrapper through `botHeader(sessionId)`, so every other
 * session gets `null` here.
 */
export function BotSessionHeader(props: BotSessionHeaderProps, env: UiEnv): unknown {
  const locale = workbenchUiLocale(env, props.locale);
  const m = messages[locale];
  const model = botHeaderModel(props.header, locale);
  if (!model.visible || !props.header) return null;
  const { h } = env;
  const metaStyle = { fontSize: 12, opacity: 0.85 } as const;
  const children: unknown[] = [
    h(
      "span",
      { "data-bot-header-part": "", style: metaStyle },
      `${m.part} ${model.part} · ${m.epoch} ${model.epoch}`,
    ),
    h("span", { "data-bot-header-usage": "", style: metaStyle }, model.usageLabel),
  ];
  if (model.pendingRollover) {
    children.push(h("span", { "data-bot-header-pending": "", style: metaStyle }, m.pendingRolloverNote));
  }
  if (model.stewardManaged) {
    children.push(h("span", { "data-bot-header-steward": "", style: metaStyle }, m.stewardManaged));
  }
  if (model.pendingCompaction) {
    children.push(
      h("span", { "data-bot-header-pending-compaction": "", style: metaStyle }, m.pendingCompactionNote),
    );
  }
  if (model.lastRolloverLabel) {
    children.push(
      h(
        "span",
        { "data-bot-header-last-rollover": "", style: metaStyle },
        `${m.lastRollover}: ${model.lastRolloverLabel}`,
      ),
    );
  }
  children.push(
    h(
      "button",
      {
        type: "button",
        style: primaryButtonStyle,
        "data-bot-rollover-button": "",
        onClick: () => env.onRollover?.(props.header?.sessionId ?? props.session),
      },
      m.rolloverButton,
    ),
  );
  return h(
    "span",
    {
      "data-bot-header": props.header.botId,
      style: {
        display: "inline-flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 10,
        padding: "6px 10px",
        border: "1px solid rgba(127,127,127,0.35)",
        borderRadius: 10,
        background: "rgba(127,127,127,0.06)",
      },
    },
    ...children,
  );
}

/** The composer badge's props: the session shown, and its header data when it is a Bot's. */
export interface BotComposerBadgeProps {
  readonly session: string;
  readonly header?: BotHeaderView | null | undefined;
  /** Explicit UI locale for this render (overrides `env.locale`/browser detection). */
  readonly locale?: MessageLocale | undefined;
}

/**
 * Composer badge (`ComposerParts` `below` slot): a compact
 * `Part X · Epoch Y` + context-usage pill with a press target, so a
 * Bot session reads as a Workbench Bot session the moment its chat
 * opens — no "+" (Add a view) press needed. Renders ONLY on
 * registered Bot sessions (`header` resolved by the host wrapper);
 * every other session (and a new-session composer, which has no
 * session) gets `null`. Pressing it fires `onComposerPress`.
 */
export function BotComposerBadge(props: BotComposerBadgeProps, env: UiEnv): unknown {
  const locale = workbenchUiLocale(env, props.locale);
  const m = messages[locale];
  const model = botHeaderModel(props.header, locale);
  if (!model.visible || !props.header) return null;
  const { h } = env;
  const metaStyle = { fontSize: 12, opacity: 0.85 } as const;
  return h(
    "span",
    {
      "data-bot-composer-badge": props.header.botId,
      "data-workbench-composer-badge": "true",
      style: {
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        padding: "3px 8px",
        border: "1px solid rgba(127,127,127,0.35)",
        borderRadius: 999,
        background: "rgba(127,127,127,0.06)",
        fontSize: 12,
      },
    },
    h(
      "span",
      { "data-bot-composer-part": "", style: metaStyle },
      `${m.part} ${model.part} · ${m.epoch} ${model.epoch}`,
    ),
    h("span", { "data-bot-composer-usage": "", style: metaStyle }, model.usageLabel),
    h(
      "button",
      {
        type: "button",
        style: { ...secondaryButtonStyle, padding: "2px 8px", fontSize: 12 },
        "data-bot-composer-press": "",
        onClick: () => env.onComposerPress?.(props.header?.sessionId ?? props.session),
      },
      m.memoryTitle,
    ),
  );
}

/** The conventions panel's props: the Bot, its saved text, and the editor draft when editing. */
export interface ConventionsPanelProps {
  readonly botId: string;
  readonly content: string;
  readonly draft?: string | undefined;
  /** All three convention layers when loaded; enables the layer selector (legacy single-layer mode otherwise). */
  readonly layered?: LayeredConventionsView | undefined;
  /** Selected convention layer (default "bot"); ignored without `layered`. */
  readonly layer?: ConventionLayer | undefined;
  /** Saved Bot name; providing it enables the profile editor block. */
  readonly botName?: string | undefined;
  /** Saved Bot profile text (registry role); pairs with `botName`. */
  readonly profile?: string | undefined;
  /** Profile draft name (controlled input); falls back to `botName`. */
  readonly draftName?: string | undefined;
  /** Profile draft text (controlled textarea); falls back to `profile`. */
  readonly draftProfile?: string | undefined;
  /** Whether the editor body is shown under the toggle header (default: shown). */
  readonly expanded?: boolean | undefined;
  /** Explicit UI locale for this render (overrides `env.locale`/browser detection). */
  readonly locale?: MessageLocale | undefined;
}

/**
 * Conventions panel: the user's verbatim conventions in an editor,
 * saveable only through the UI bridge (`onSaveLayerConventions` for
 * the selected layer when layered data is supplied, else the legacy
 * `onSaveConventions`). There is no model-side path to this save.
 * Above the layers, when `botName` is supplied, sits the Bot's own
 * profile editor (name/profile only — saving it can never touch
 * conventions). The header row toggles the body collapsed/expanded
 * (`onToggleConventionsPanel`).
 */
export function ConventionsPanel(props: ConventionsPanelProps, env: UiEnv): unknown {
  const { h } = env;
  const m = messages[workbenchUiLocale(env, props.locale)];
  const layered = props.layered;
  const layer: ConventionLayer = props.layer ?? "bot";
  const savedContent = layered !== undefined ? layered[layer] : props.content;
  const value = props.draft ?? savedContent;
  const expanded = props.expanded ?? true;
  const toggle = h(
    "button",
    {
      type: "button",
      style: panelToggleStyle,
      "data-conventions-toggle": "",
      "aria-expanded": expanded,
      onClick: () => env.onToggleConventionsPanel?.(props.botId),
    },
    `${expanded ? m.collapse : m.expand} ${m.conventionsTitle}`,
  );
  if (!expanded) {
    return h("section", { "data-conventions-panel": props.botId, style: panelStyle }, toggle);
  }
  const editorStyle = {
    width: "100%",
    boxSizing: "border-box" as const,
    minHeight: 80,
    padding: "6px 8px",
    borderRadius: 6,
    border: "1px solid rgba(127,127,127,0.45)",
    background: "transparent",
    color: "inherit",
    fontSize: 13,
  };
  const parts: unknown[] = [toggle];
  if (props.botName !== undefined) {
    const nameValue = props.draftName ?? props.botName;
    const profileValue = props.draftProfile ?? props.profile ?? "";
    parts.push(
      h(
        "label",
        { style: { ...fieldStyle, marginTop: 6 }, "data-profile-name-field": "" },
        m.botName,
        h("input", {
          style: inputStyle,
          "data-profile-name": "",
          value: nameValue,
          onChange: (event: { target?: { value?: unknown } } | undefined) =>
            env.onBotProfileDraft?.(props.botId, {
              name: typeof event?.target?.value === "string" ? event.target.value : "",
            }),
        }),
      ),
      h(
        "label",
        { style: { ...fieldStyle, marginTop: 6 }, "data-profile-text-field": "" },
        m.botProfile,
        h("textarea", {
          "data-profile-editor": "",
          style: { ...editorStyle, minHeight: 56, resize: "vertical" as const },
          rows: 3,
          placeholder: m.botProfileHint,
          value: profileValue,
          onChange: (event: { target?: { value?: unknown } } | undefined) =>
            env.onBotProfileDraft?.(props.botId, {
              profile: typeof event?.target?.value === "string" ? event.target.value : "",
            }),
        }),
        h("span", { style: { fontSize: 11, opacity: 0.75 } }, m.botProfileHint),
      ),
      h(
        "button",
        {
          type: "button",
          style: { ...primaryButtonStyle, marginTop: 6 },
          "data-profile-save": "",
          onClick: () =>
            void env.onSaveBotProfile?.(props.botId, { name: nameValue, profile: profileValue }),
        },
        m.saveProfile,
      ),
    );
  }
  if (layered !== undefined) {
    const layerButton = (key: ConventionLayer, label: string): unknown =>
      h(
        "button",
        {
          type: "button",
          "data-conv-layer-panel": key,
          style:
            layer === key
              ? { ...primaryButtonStyle, padding: "3px 10px", marginRight: 4 }
              : { ...secondaryButtonStyle, padding: "3px 10px", marginRight: 4 },
          onClick: () => env.onConventionLayer?.(props.botId, key),
        },
        label,
      );
    parts.push(
      h(
        "div",
        { style: { marginTop: 10, marginBottom: 6 }, "data-conv-layers-panel": "" },
        layerButton("global", m.convLayerGlobal),
        layerButton("workspace", m.convLayerWorkspace),
        layerButton("bot", m.convLayerBot),
      ),
    );
  }
  parts.push(
    h("textarea", {
      "data-conventions-editor": "",
      style: editorStyle,
      value,
      onChange: (event: { target?: { value?: unknown } } | undefined) =>
        env.onConventionsDraft?.(props.botId, typeof event?.target?.value === "string" ? event.target.value : ""),
    }),
    h(
      "button",
      {
        type: "button",
        style: { ...primaryButtonStyle, marginTop: 6 },
        "data-conventions-save": "",
        onClick: () => {
          if (layered !== undefined && env.onSaveLayerConventions !== undefined) {
            void env.onSaveLayerConventions(props.botId, layer, value);
          } else {
            void env.onSaveConventions?.(props.botId, value);
          }
        },
      },
      m.save,
    ),
  );
  return h("section", { "data-conventions-panel": props.botId, style: panelStyle }, ...parts);
}

/** Localized label for a reflection lifecycle state (shared by both workbench surfaces). */
export function reflectionStatusLabel(
  status: ReflectionStatusView["status"],
  m: (typeof messages)[MessageLocale],
): string {
  switch (status) {
    case "running":
      return m.statusRunning;
    case "succeeded":
      return m.reflectionSucceeded;
    case "skipped":
      return m.reflectionSkipped;
    case "failed":
      return m.reflectionFailed;
    default:
      return m.statusIdle;
  }
}

/** Localized label for a pending-check status (raw enum strings never reach the UI). */
export function pendingCheckStatusLabel(
  status: PendingCheck["status"],
  m: (typeof messages)[MessageLocale],
): string {
  switch (status) {
    case "confirmed":
      return m.pendingConfirmed;
    case "dismissed":
      return m.pendingDismissed;
    default:
      return m.pendingOpen;
  }
}

/** Per-check editor drafts (PR-12): chosen layer and/or tweaked convention text. */
export interface PendingCheckDraft {
  readonly layer?: ConventionLayer | undefined;
  readonly text?: string | undefined;
}

/** The cognition panel's props: the panel data, and the history version picked for diffing. */
export interface CognitionPanelProps {
  readonly panel?: CognitionPanelView | null | undefined;
  readonly selectedHistoryName?: string | undefined;
  /** Whether the panel body is shown under the toggle header (default: shown). */
  readonly expanded?: boolean | undefined;
  /** Explicit UI locale for this render (overrides `env.locale`/browser detection). */
  readonly locale?: MessageLocale | undefined;
  /** PR-12: manual cognition editor draft (absent = the saved text). */
  readonly cognitionDraft?: string | null | undefined;
  /** PR-12: pending-check editor drafts by check id. */
  readonly pendingDrafts?: Readonly<Record<string, PendingCheckDraft>> | undefined;
  /** PR-12: episode ids currently expanded in the timeline. */
  readonly expandedEpisodeIds?: readonly number[] | undefined;
  /** PR-12: raw events fetched per expanded episode id. */
  readonly episodeEventsById?: Readonly<Record<number, readonly EventRecord[]>> | undefined;
  /** PR #18 §3: manual reflection just clicked for this Bot (shows 运行中 regardless of polled status). */
  readonly reflectionPending?: boolean | undefined;
}

/**
 * Cognition panel: current `cognition.md`, the newest history
 * versions (at most 5) each with a one-click rollback, a line diff
 * of the picked version against current, and the pending
 * verification items from `pending_checks.json`, shown plainly. The
 * header row toggles the body collapsed/expanded
 * (`onToggleCognitionPanel`).
 */
export function CognitionPanel(props: CognitionPanelProps, env: UiEnv): unknown {
  if (!props.panel) return null;
  const { h } = env;
  const m = messages[workbenchUiLocale(env, props.locale)];
  const { panel } = props;
  const expanded = props.expanded ?? true;
  const toggle = h(
    "button",
    {
      type: "button",
      style: panelToggleStyle,
      "data-cognition-toggle": "",
      "aria-expanded": expanded,
      onClick: () => env.onToggleCognitionPanel?.(panel.botId),
    },
    `${expanded ? m.collapse : m.expand} ${m.cognitionTitle}`,
  );
  if (!expanded) {
    return h("section", { "data-cognition-panel": panel.botId, style: panelStyle }, toggle);
  }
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
        m.rollback,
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
  const cognitionViewStyle = {
    whiteSpace: "pre-wrap",
    overflowX: "auto",
    margin: "6px 0",
    padding: "6px 8px",
    borderRadius: 6,
    border: "1px solid rgba(127,127,127,0.3)",
    background: "rgba(127,127,127,0.08)",
    fontSize: 12,
  } as const;
  const cognitionDraftValue = props.cognitionDraft ?? panel.current;
  const smallLabelStyle = { fontSize: 11, opacity: 0.8 } as const;

  // Reflection status (PR-12): lifecycle, last run, cursor + pending
  // counts, configured reflection model, and the manual trigger.
  const rs = panel.reflectionStatus;
  const reflectionSection = h(
    "div",
    { "data-reflection-status": "", style: { marginTop: 8 } },
    h("h4", { style: { margin: "8px 0 2px", fontSize: 12 } }, m.reflectionStatusTitle),
    rs === undefined && props.reflectionPending !== true
      ? h("p", { style: smallLabelStyle }, m.none)
      : rs === undefined
        ? h(
            "div",
            { "data-reflection-state": "", style: { fontSize: 12 } },
            m.statusRunning,
          )
        : h(
          "div",
          null,
          h(
            "div",
            { "data-reflection-state": "", style: { fontSize: 12 } },
            (() => {
              if (props.reflectionPending === true) return m.statusRunning;
              const reasonText = formatReflectionReason(rs.status, rs.reason, m);
              return `${reflectionStatusLabel(rs.status, m)}${reasonText !== null ? ` — ${reasonText}` : ""}`;
            })(),
          ),
          h(
            "div",
            { style: smallLabelStyle },
            `${m.lastReflection}: ${rs.lastRunAt.length > 0 ? rs.lastRunAt : m.none} · ${m.reflectionCursor}: e${rs.lastEventId} / ep${rs.lastEpisodeId}`,
          ),
          h(
            "div",
            { style: smallLabelStyle },
            `${rs.pendingEvents} ${m.pendingNewEvents} · ${rs.pendingBookmarks} ${m.pendingBookmarks} · ${rs.pendingEpisodes} ${m.pendingEpisodes}`,
          ),
          h(
            "div",
            { style: smallLabelStyle },
            `${m.reflectModelLabel}: ${rs.reflectModel ?? m.none}`,
          ),
        ),
    h(
      "button",
      {
        type: "button",
        style: { ...secondaryButtonStyle, marginTop: 4 },
        "data-reflect-now": "",
        disabled: props.reflectionPending === true,
        "aria-busy": props.reflectionPending === true,
        onClick: () => void env.onRequestReflection?.(panel.botId),
      },
      m.reflectNow,
    ),
  );

  // Pending checks (PR-12): open proposals/conflicts carry the
  // layer choice, optional text tweak, approve and dismiss controls;
  // resolved entries stay visible as plain records.
  const pending = panel.pendingChecks.map((check) => {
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
    const parts: unknown[] = [
      h(
        "div",
        { style: { fontSize: 11, opacity: 0.8 } },
        isProposal ? m.proposedConvention : m.conflictSuspect,
      ),
      h("div", null, check.conventionExcerpt),
      h("div", null, check.suspicion),
      h(
        "div",
        { "data-pending-evidence": check.id, style: smallLabelStyle },
        `${m.evidenceLabel}: ${evidenceIds.map((id) => `[#e${id}]`).join(" ") || m.none}`,
      ),
    ];
    if (isOpen && isProposal) {
      const layerButton = (key: ConventionLayer, label: string): unknown =>
        h(
          "button",
          {
            type: "button",
            "data-pending-layer": `${check.id}:${key}`,
            style:
              layer === key
                ? { ...primaryButtonStyle, padding: "2px 8px", marginRight: 4, fontSize: 12 }
                : { ...secondaryButtonStyle, padding: "2px 8px", marginRight: 4, fontSize: 12 },
            onClick: () => env.onPendingDraft?.(panel.botId, check.id, { layer: key }),
          },
          label,
        );
      parts.push(
        h(
          "div",
          { style: { margin: "4px 0" }, "data-pending-layers": check.id },
          layerButton("global", m.convLayerGlobal),
          layerButton("workspace", m.convLayerWorkspace),
          layerButton("bot", m.convLayerBot),
        ),
        h("textarea", {
          "data-pending-text": check.id,
          rows: 2,
          style: {
            ...cognitionViewStyle,
            width: "100%",
            boxSizing: "border-box" as const,
            minHeight: 48,
            maxHeight: 120,
            height: "auto",
            resize: "vertical" as const,
            overflow: "auto" as const,
          },
          value: textValue,
          onChange: (event: { target?: { value?: unknown } } | undefined) =>
            env.onPendingDraft?.(panel.botId, check.id, {
              text: typeof event?.target?.value === "string" ? event.target.value : "",
            }),
        }),
      );
    }
    if (isOpen) {
      parts.push(
        h(
          "div",
          { style: { margin: "4px 0" } },
          h(
            "button",
            {
              type: "button",
              style: { ...primaryButtonStyle, padding: "2px 10px", marginRight: 4, fontSize: 12 },
              "data-pending-approve": check.id,
              onClick: () => void env.onApprovePendingCheck?.(panel.botId, check.id, layer, textValue),
            },
            m.approveConvention,
          ),
          h(
            "button",
            {
              type: "button",
              style: { ...secondaryButtonStyle, padding: "2px 10px", fontSize: 12 },
              "data-pending-dismiss": check.id,
              onClick: () => void env.onDismissPendingCheck?.(panel.botId, check.id),
            },
            m.dismissCheck,
          ),
        ),
      );
    }
    parts.push(h("div", { style: smallLabelStyle }, pendingCheckStatusLabel(check.status, m)));
    return h("div", { "data-pending-check": check.id, key: check.id, style: { marginBottom: 8 } }, ...parts);
  });

  // Episode timeline (PR-12): reverse-chronological episodes with
  // expand-to-raw-events (fetched by the wrapper on first expand).
  const episodes = panel.episodes ?? [];
  const expandedEpisodeIds = props.expandedEpisodeIds ?? [];
  const episodeNodes = episodes.map((episode) => {
    const isExpanded = expandedEpisodeIds.includes(episode.id);
    const loaded = props.episodeEventsById?.[episode.id];
    const eventsNode = !isExpanded
      ? null
      : h(
          "div",
          { "data-episode-events": String(episode.id), style: { margin: "4px 0 4px 8px" } },
          loaded === undefined
            ? h("div", { style: smallLabelStyle }, m.loading)
            : loaded.length === 0
              ? h("div", { style: smallLabelStyle }, m.noEventsInEpisode)
              : loaded.map((event) =>
                  h(
                    "div",
                    { key: String(event.id), style: { fontSize: 12, whiteSpace: "pre-wrap", overflowX: "auto" } },
                    `[#e${event.id}] ${event.actor}/${event.kind}: ${event.content}`,
                  ),
                ),
        );
    return h(
      "div",
      { "data-episode": String(episode.id), key: String(episode.id), style: { marginBottom: 8 } },
      h("div", { "data-episode-title": String(episode.id) }, episode.title),
      h(
        "div",
        { style: smallLabelStyle },
        `${episode.kind} · ${episode.ts} · ${m.eventsLabel} ${episode.startEventId}-${episode.endEventId}`,
      ),
      h("div", { style: { fontSize: 12, whiteSpace: "pre-wrap" } }, episode.summary),
      h(
        "button",
        {
          type: "button",
          style: { ...secondaryButtonStyle, padding: "2px 8px", fontSize: 12, marginTop: 2 },
          "data-episode-expand": String(episode.id),
          onClick: () => env.onExpandEpisode?.(panel.botId, episode.id),
        },
        isExpanded ? m.collapse : m.expand,
      ),
      eventsNode,
    );
  });

  return h(
    "section",
    { "data-cognition-panel": panel.botId, style: panelStyle },
    toggle,
    h("pre", { "data-cognition-current": "", style: cognitionViewStyle }, panel.current),
    h(
      "label",
      { style: { ...fieldStyle, marginTop: 6 } },
      m.editCognition,
      h("textarea", {
        "data-cognition-editor": "",
        style: { ...cognitionViewStyle, width: "100%", boxSizing: "border-box" as const, minHeight: 80 },
        value: cognitionDraftValue,
        onChange: (event: { target?: { value?: unknown } } | undefined) =>
          env.onCognitionDraft?.(panel.botId, typeof event?.target?.value === "string" ? event.target.value : ""),
      }),
    ),
    h(
      "button",
      {
        type: "button",
        style: { ...primaryButtonStyle, marginTop: 4 },
        "data-cognition-save": "",
        onClick: () => void env.onSaveCognition?.(panel.botId, cognitionDraftValue),
      },
      m.saveCognition,
    ),
    reflectionSection,
    h("h4", { style: { margin: "8px 0 2px", fontSize: 12 } }, m.pendingChecksTitle),
    ...(pending.length > 0 ? pending : [h("p", { "data-pending-checks-empty": "", style: { fontSize: 12, opacity: 0.8 } }, m.none)]),
    h("h4", { style: { margin: "8px 0 2px", fontSize: 12 } }, m.episodeTimelineTitle),
    ...(episodeNodes.length > 0
      ? episodeNodes
      : [h("p", { "data-episode-timeline-empty": "", style: { fontSize: 12, opacity: 0.8 } }, m.none)]),
    h("h4", { style: { margin: "8px 0 2px", fontSize: 12 } }, m.historyTitle),
    ...(history.length > 0 ? history : [h("p", { "data-cognition-history-empty": "", style: { fontSize: 12, opacity: 0.8 } }, m.noHistory)]),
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
  /**
   * The `Translations` registry token (`chord.translations`, v1; real
   * peer or fallback). With `translations`, registration contributes
   * this plugin's catalogs there — without it, Pi Roam renders raw
   * message keys (`workbenchSection`, `newWorkspaceBot`) for every
   * `MessageData` title in the sidebar and the Cmd+K palette.
   */
  Translations?: unknown;
  /** The catalog entries (`catalog.translations`) for the `Translations` contribution. */
  translations?: unknown;
  /** Body-group order: after the coding app's Places (50), before later groups. */
  order?: number | undefined;
  /**
   * The memory side entry's component (`slot: "side"`): receives
   * `{ session, conversation, route }` through the host's `sidePart`
   * builder (or the host-shaped props headlessly). The Bot header
   * wrapper serves both slots: the Coding App never renders
   * `slot: "header"` (`placed === false` there), so the side entry is
   * what actually mounts in a Bot chat — header + conventions +
   * cognition. Absent: no side entry is contributed.
   */
  botSideComponent?: unknown;
  /**
   * The side entry's command handlers component (`sidePart`'s
   * `commands`): mounted by the host's `SessionCommands` in every
   * session view with a side area, so `Ctrl+K → Start new segment`
   * exists in a Bot chat even before the side panel opens. Draws
   * nothing; calls `useCommand` at its top level.
   */
  botSideCommandsComponent?: unknown;
  /**
   * Builds the `slot: "side"` entry from
   * `{ token, title, icon, component, commands }` — the peer's real
   * `sidePart` when loaded (`web-host.ts` `buildSidePartEntry`), a
   * structural twin with the same output shape headlessly.
   */
  sidePartFactory?: ((entry: {
    readonly token: { readonly part: string };
    readonly title: unknown;
    readonly icon: unknown;
    readonly component: unknown;
    readonly commands?: unknown;
    readonly placement?: "beside" | "below" | "grouped" | undefined;
    readonly opens?: "menu" | "open" | undefined;
  }) => unknown) | undefined;
  /** The side entry's token (`{ part }`); defaults to `<plugin>.memory`. */
  sideToken?: { readonly part: string } | undefined;
  /** The side entry's icon component (peer icon or headless stand-in). */
  sideIcon?: unknown;
  /**
   * The composer badge component (`ComposerParts`, `below` slot):
   * compact Part/Epoch/usage pill for Bot sessions only. Absent: no
   * composer part is contributed.
   */
  composerBadgeComponent?: unknown;
  /** Contributes one `ComposerParts` entry (peer `composerPart()` or fallback). */
  composerPartFn?: ((self: { contribute(token: unknown, value: unknown): void }, part: unknown) => void) | undefined;
}

/** The ids `registerWorkbenchWeb` declared, for callers/tests that audit registration. */
export interface WorkbenchWebRegistration {
  readonly railSectionPart: string;
  readonly botHeaderPart: string;
  /** The memory side entry's part (`<plugin>.memory`), or `null` when none was contributed. */
  readonly botSidePart: string | null;
  /** The composer badge's part (`<plugin>.composer-badge`), or `null` when none was contributed. */
  readonly composerBadgePart: string | null;
  readonly commandIds: readonly string[];
  /** Whether the catalogs were contributed to the `Translations` registry. */
  readonly translationsContributed: boolean;
}

/**
 * Register the workbench UI from the web facet: this plugin's
 * translations, the sidebar body group, the Bot session header item,
 * the three palette commands, and the page-hold command handlers.
 * Additive only by construction — the deps carry no rail-view token
 * and this function contributes to no component-registry, so it
 * cannot replace the sidebar another plugin owns.
 */
export function registerWorkbenchWeb(
  self: { contribute(token: unknown, value: unknown): void },
  deps: WorkbenchWebRegistrationDeps,
): WorkbenchWebRegistration {
  const railSectionPart = workbenchPlugin.id("rail-section");
  const botHeaderPart = workbenchPlugin.id("bot-header");
  // Catalogs first (the peer's own places facet contributes its
  // translations before anything else): every MessageData title this
  // facet declares — rail section, palette commands — renders from
  // the contributed catalogs in the active language.
  const translationsContributed = deps.Translations !== undefined && deps.translations !== undefined;
  if (translationsContributed) {
    self.contribute(deps.Translations, deps.translations);
  }
  self.contribute(deps.CodingRailSections, [
    {
      // Dual spelling for Pi Roam 1.10.0 + 1.11.0: 1.11 reads
      // `part`/`slot`/`component`, 1.10 reads `id`/`Section` (same
      // props: `{ root, model }`); each host ignores the other's
      // fields, and `title` is a body MessageData in both.
      slot: "body",
      part: railSectionPart,
      id: railSectionPart,
      title: deps.titleFor("workbenchSection"),
      order: deps.order ?? 60,
      component: deps.railSectionComponent,
      Section: deps.railSectionComponent,
    },
  ]);
  // Session parts in ONE contribution (chord refuses a second
  // contribution to the same registry from one facet): the header
  // item for `placed === true` hosts, plus — because the Coding App
  // never renders the header (`placed === false` there, so
  // `parts.header` is dropped for `SessionTitle`) — the memory SIDE
  // entry, which is what actually mounts in a Bot chat: same
  // wrapper (header + conventions + cognition, `null` on non-Bot
  // sessions), its `commands` mounting `Ctrl+K → Start new segment`
  // through the host's `SessionCommands` even before the panel
  // opens. The side entry's shape is built by the host's `sidePart`
  // (real peer) or its structural twin (headless).
  const sideToken = deps.sideToken ?? { part: workbenchPlugin.id("memory") };
  const sessionParts: unknown[] = [
    { slot: "header", part: botHeaderPart, component: deps.botHeaderComponent },
  ];
  let botSidePart: string | null = null;
  if (deps.botSideComponent !== undefined) {
    const sideEntryInput = {
      token: sideToken,
      title: deps.titleFor("memoryTitle"),
      icon: deps.sideIcon,
      component: deps.botSideComponent,
      // Explicit (not just the builder's defaults): the Coding App's
      // "+" (Add a view) menu offers exactly the side entries whose
      // `opens` is `"menu"` (`frameParts` in coding/session-parts.ts,
      // `addable` in add-view.tsx), so "Workbench memory" is
      // discoverable there beside the transcript.
      placement: "beside" as const,
      opens: "menu" as const,
      ...(deps.botSideCommandsComponent === undefined ? {} : { commands: deps.botSideCommandsComponent }),
    };
    const sideEntry =
      deps.sidePartFactory !== undefined
        ? deps.sidePartFactory(sideEntryInput)
        : {
            slot: "side",
            part: sideToken.part,
            title: sideEntryInput.title,
            icon: sideEntryInput.icon,
            component: sideEntryInput.component,
            pieceOf: () => [] as readonly string[],
            placement: "beside",
            opens: "menu",
            tabs: "one",
            tabTitle: () => undefined,
            keepMounted: false,
            ...("commands" in sideEntryInput ? { commands: sideEntryInput.commands } : {}),
          };
    sessionParts.push(sideEntry);
    botSidePart = sideToken.part;
  }
  self.contribute(deps.SessionParts, sessionParts);
  // Composer badge: the compact Part/Epoch pill under the field, so a
  // Bot session is recognizable before any "+" press. Bot-only is
  // enforced by the badge wrapper itself (non-Bot sessions resolve
  // no header and draw nothing).
  let composerBadgePart: string | null = null;
  if (deps.composerBadgeComponent !== undefined && deps.composerPartFn !== undefined) {
    composerBadgePart = workbenchPlugin.id("composer-badge");
    deps.composerPartFn(self, {
      slot: "below",
      part: composerBadgePart,
      component: deps.composerBadgeComponent,
    });
  }
  for (const cmd of workbenchCommandObjects(deps.titleFor)) {
    deps.commandFn(self, cmd);
  }
  deps.pageHoldFn(self, deps.commandHoldComponent);
  return {
    railSectionPart,
    botHeaderPart,
    botSidePart,
    composerBadgePart,
    commandIds: WORKBENCH_COMMANDS.map((def) => def.id),
    translationsContributed,
  };
}

/** Deps for `registerWorkbenchApp` (host-resolved in `web.tsx`). */
export interface WorkbenchAppRegistrationDeps {
  /** Registers one standalone app (peer `appView()` or the headless fallback). */
  appViewFn: (self: { contribute(token: unknown, value: unknown): void }, app: unknown) => void;
  /** The app id (`lihui.workbench.app`); defaults to the plugin maker's `app`. */
  appId?: string | undefined;
  titleFor: (key: keyof typeof messages.en) => unknown;
  /** The Home-card / title-bar icon component (peer icon or stand-in). */
  icon?: unknown;
  /** The standalone app root component. */
  component: unknown;
}

/** What `registerWorkbenchApp` declared, for callers/tests that audit registration. */
export interface WorkbenchAppRegistration {
  readonly appId: string;
}

/**
 * Register the standalone Workbench app (`lihui.workbench.app`) on the
 * Pi Roam Home screen beside Coding, through the official `appView`
 * API (Pi Roam 1.10.0/1.11.0 `docs/apps.md` + `plugins/coding/web.tsx`:
 * `{ id, title, icon, component, extendIntoTitleBar }`; without a
 * `route` the component receives `AppProps<undefined>` — this app
 * declares no address piece of its own). Additive only: the Coding App
 * integration above is untouched, so users who open Coding are
 * unaffected.
 */
export function registerWorkbenchApp(
  self: { contribute(token: unknown, value: unknown): void },
  deps: WorkbenchAppRegistrationDeps,
): WorkbenchAppRegistration {
  const appId = deps.appId ?? workbenchPlugin.id("app");
  deps.appViewFn(self, {
    id: appId,
    title: deps.titleFor("title"),
    icon: deps.icon,
    component: deps.component,
    extendIntoTitleBar: true,
  });
  return { appId };
}
