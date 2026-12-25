// The web facet (one per browser tab): the workbench's additive UI
// for Pi Roam 1.11.0 — a `CodingRailSections` body group (workspaces
// with their Bots and execution sessions), a `SessionParts` header
// item shown only on Bot sessions (part/epoch/usage + the rollover
// button, plus the conventions and cognition panels), and the
// command-palette entries. Registration itself lives in `ui.ts`
// (`registerWorkbenchWeb`); this file only wraps the presentational
// components in real host wiring: held UI-bridge data, session
// links, and `useCommand` handlers.
//
// Coexistence rule: nothing here registers or replaces the rail's
// own view — `pi-roam-threads` may replace it in the same sidebar
// while this facet's body group draws inside it.
//
// No JSX and no static host-package imports, by design (see
// `web-host.ts`): elements are built through the resolved element
// factory, so this file type-checks, loads, and registers headlessly
// as well as in a real page.

import {
  WorkbenchUiContract,
  resolveBridgeContext,
  type BotHeaderView,
  type CognitionPanelView,
  type ConventionsView,
  type WorkbenchSnapshot,
} from "./contract.ts";
import { defineFacet } from "./host.ts";
import { messages } from "./messages.ts";
import {
  BotSessionHeader,
  CognitionPanel,
  ConventionsPanel,
  WorkbenchRailSection,
  registerWorkbenchWeb,
  workbenchCommandHandlers,
  workbenchCommandObjects,
  type UiEnv,
} from "./ui.ts";
import {
  CodingRailSectionsToken,
  SessionPartsToken,
  elementFactory,
  reactHooks,
  realUseCommand,
  realUseHeld,
  realUseLinks,
  registerPageHold,
  registerWebCommand,
  webMessageTitle,
} from "./web-host.ts";

/** The held UI-bridge reference's plain call shape (chord held access, structural). */
interface HeldUiPlain {
  [method: string]: (args: Record<string, unknown>, ctx: object) => Promise<unknown>;
}

function heldUiPlain(): HeldUiPlain | null {
  if (!realUseHeld) return null;
  const hold = realUseHeld(WorkbenchUiContract, {}, [
    "workbenchSnapshot",
    "botHeader",
    "requestBotRollover",
    "readConventions",
    "saveConventions",
    "cognitionPanel",
    "rollbackCognition",
    "createWorkspaceBot",
  ]) as { kind?: string; held?: { plain?: HeldUiPlain } } | undefined;
  return hold?.kind === "ready" ? (hold.held?.plain ?? null) : null;
}

async function callUi<T>(method: string, args: Record<string, unknown>): Promise<T | null> {
  const plain = heldUiPlain();
  const fn = plain?.[method];
  if (!fn) return null;
  try {
    return (await fn(args, resolveBridgeContext(undefined))) as T;
  } catch {
    return null;
  }
}

/**
 * One-shot data fetch for a wrapper: real React state/effects when
 * the host React loaded; `null` (render nothing yet) headlessly,
 * where wrappers are never mounted — tests drive `ui.ts` directly.
 */
function useUiFetch<T>(load: () => Promise<T | null>, deps: readonly unknown[]): T | null {
  const stateHook = reactHooks.useState;
  const effectHook = reactHooks.useEffect;
  if (!stateHook || !effectHook) return null;
  const [value, setValue] = stateHook(null) as [T | null, (next: T | null) => void];
  effectHook(() => {
    let live = true;
    void load().then((next) => {
      if (live) setValue(next);
    });
    return () => {
      live = false;
    };
  }, deps);
  return value;
}

/** Mutable draft state for the editor/forms (real hooks when present). */
function useUiDraft<T>(initial: T): [T, (next: T) => void] {
  const stateHook = reactHooks.useState;
  if (!stateHook) return [initial, () => {}];
  return stateHook(initial) as [T, (next: T) => void];
}

/** Session navigation through the host's links (coding app workspace target). */
function useOpenSession(): ((sessionId: string) => void) | undefined {
  if (!realUseLinks) return undefined;
  const links = realUseLinks() as { open?: (target: unknown) => void } | undefined;
  if (typeof links?.open !== "function") return undefined;
  const open = links.open;
  return (sessionId: string) => open({ kind: "workspace", workspace: sessionId });
}

/** The sidebar body group: snapshot in, grouped workspaces out. */
export function WorkbenchRailSectionWrapper(): unknown {
  const openSession = useOpenSession();
  const snapshot = useUiFetch<WorkbenchSnapshot>(
    () => callUi<WorkbenchSnapshot>("workbenchSnapshot", {}),
    [],
  );
  const env: UiEnv = { h: elementFactory, ...(openSession ? { onOpenSession: openSession } : {}) };
  return WorkbenchRailSection({ snapshot }, env);
}

/**
 * The Bot session header item: part/epoch/usage + "换新段", with the
 * conventions editor and cognition panel below it. `botHeader`
 * resolves only for registered Bot sessions — any other session
 * renders `null` (the presentational component enforces it too).
 */
export function BotSessionHeaderWrapper(props: { session: string; conversation?: string }): unknown {
  const header = useUiFetch<BotHeaderView>(
    () => callUi<BotHeaderView>("botHeader", { sessionId: props.session }),
    [props.session],
  );
  const botId = header?.botId;
  const conventions = useUiFetch<ConventionsView>(
    () => (botId ? callUi<ConventionsView>("readConventions", { botId }) : Promise.resolve(null)),
    [botId],
  );
  const cognition = useUiFetch<CognitionPanelView>(
    () => (botId ? callUi<CognitionPanelView>("cognitionPanel", { botId }) : Promise.resolve(null)),
    [botId],
  );
  const [draft, setDraft] = useUiDraft<string | null>(null);
  const [selectedHistory, setSelectedHistory] = useUiDraft("");
  const rollover = (sessionId: string): void => {
    void callUi("requestBotRollover", { sessionId, reason: "manual" });
  };
  // The palette's rollover command, mounted here where the session is known.
  if (realUseCommand) {
    const cmd = workbenchCommandObjects(webMessageTitle).find(
      (entry) => (entry as { id?: string }).id === "lihui.workbench.rollover",
    );
    realUseCommand(cmd, () => rollover(props.session));
  }
  if (!header) return null;
  const env: UiEnv = {
    h: elementFactory,
    onRollover: rollover,
    onConventionsDraft: (_botId, content) => setDraft(content),
    onSaveConventions: (saveBotId, content) => {
      void callUi("saveConventions", { botId: saveBotId, content });
    },
    onSelectHistory: (_botId, name) => setSelectedHistory(name),
    onRollbackCognition: (rollbackBotId, name) => {
      void callUi("rollbackCognition", { botId: rollbackBotId, historyName: name });
    },
    onCommandRollover: rollover,
  };
  const parts: unknown[] = [BotSessionHeader({ session: props.session, header }, env)];
  if (conventions) {
    parts.push(
      ConventionsPanel(
        {
          botId: conventions.botId,
          content: conventions.content,
          ...(draft === null ? {} : { draft }),
        },
        env,
      ),
    );
  }
  if (cognition) {
    parts.push(
      CognitionPanel(
        { panel: cognition, ...(selectedHistory ? { selectedHistoryName: selectedHistory } : {}) },
        env,
      ),
    );
  }
  return elementFactory("span", { "data-bot-session-parts": props.session }, ...parts);
}

/**
 * Page-life command handlers: "新建工作区 / 新建 Bot" opens the
 * create form, "编辑约定" opens the conventions editor (for the
 * snapshot's first Bot — per-session editing lives in the header
 * item). The rollover command is session-scoped and mounted by the
 * header wrapper instead.
 */
export function WorkbenchCommandHoldWrapper(): unknown {
  const snapshot = useUiFetch<WorkbenchSnapshot>(
    () => callUi<WorkbenchSnapshot>("workbenchSnapshot", {}),
    [],
  );
  const firstBotId = snapshot?.workspaces.flatMap((group) => group.bots)[0]?.bot.botId;
  const conventions = useUiFetch<ConventionsView>(
    () =>
      firstBotId
        ? callUi<ConventionsView>("readConventions", { botId: firstBotId })
        : Promise.resolve(null),
    [firstBotId],
  );
  const [panel, setPanel] = useUiDraft<"create" | "conventions" | "">("");
  const handlers = workbenchCommandHandlers({
    h: elementFactory,
    onCommandNewWorkspaceBot: () => setPanel("create"),
    onCommandEditConventions: () => setPanel("conventions"),
  });
  if (realUseCommand) {
    const cmds = workbenchCommandObjects(webMessageTitle) as Array<{ id: string }>;
    const byId = new Map(cmds.map((cmd) => [cmd.id, cmd]));
    realUseCommand(byId.get("lihui.workbench.new-workspace-bot"), handlers.newWorkspaceBot);
    realUseCommand(byId.get("lihui.workbench.edit-conventions"), handlers.editConventions);
  }
  if (panel === "") return null;
  const env: UiEnv = {
    h: elementFactory,
    onSaveConventions: (botId, content) => {
      void callUi("saveConventions", { botId, content });
    },
  };
  if (panel === "conventions" && conventions) {
    return ConventionsPanel({ botId: conventions.botId, content: conventions.content }, env);
  }
  if (panel === "create") {
    const readField = (
      event: { currentTarget?: { form?: { querySelector?: (sel: string) => { value?: unknown } | null } | null } },
      selector: string,
    ): string => {
      const value = event?.currentTarget?.form?.querySelector?.(selector)?.value;
      return typeof value === "string" ? value : "";
    };
    return elementFactory(
      "form",
      { "data-workbench-create": "" },
      elementFactory("span", null, messages.zh.newWorkspaceBot),
      elementFactory("input", { "data-create-workspace-id": "", name: "workspaceId", placeholder: "workspaceId" }),
      elementFactory("input", { "data-create-workspace-name": "", name: "workspaceName", placeholder: "workspace name" }),
      elementFactory("input", { "data-create-workspace-dir": "", name: "workspaceDir", placeholder: "/path/to/project" }),
      elementFactory("input", { "data-create-bot-id": "", name: "botId", placeholder: "botId" }),
      elementFactory("input", { "data-create-bot-name": "", name: "botName", placeholder: "bot name" }),
      elementFactory(
        "button",
        {
          type: "button",
          "data-create-submit": "",
          onClick: (event: Parameters<typeof readField>[0]) => {
            const workspaceId = readField(event, "[data-create-workspace-id]");
            const botId = readField(event, "[data-create-bot-id]");
            void callUi("createWorkspaceBot", {
              input: {
                workspace: {
                  workspaceId,
                  name: readField(event, "[data-create-workspace-name]") || workspaceId,
                  dir: readField(event, "[data-create-workspace-dir]"),
                },
                bot: {
                  botId,
                  name: readField(event, "[data-create-bot-name]") || botId,
                  workspaceId,
                },
              },
            }).then(() => setPanel(""));
          },
        },
        messages.zh.save,
      ),
    );
  }
  return null;
}

export default defineFacet((_host, self) => {
  registerWorkbenchWeb(self, {
    CodingRailSections: CodingRailSectionsToken,
    SessionParts: SessionPartsToken,
    commandFn: registerWebCommand,
    pageHoldFn: registerPageHold,
    titleFor: webMessageTitle,
    railSectionComponent: WorkbenchRailSectionWrapper,
    botHeaderComponent: BotSessionHeaderWrapper,
    commandHoldComponent: WorkbenchCommandHoldWrapper,
  });
});
