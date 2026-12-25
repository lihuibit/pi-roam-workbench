// Host wrappers for the workbench UI (PR-6, QA round-2 hooks fix):
// the React components `web.tsx` registers. Every wrapper calls its
// hooks at the TOP LEVEL of the component body — `useHeld` first
// (unconditionally, with `[]` subscribed members), then state and
// effects — and passes the resulting `held.plain` reference INTO
// effects and event handlers as a plain value. No hook is ever called
// inside an effect, a callback, or a helper invoked from one, so
// React 19 never sees an invalid hook call. RPC failures are surfaced
// in component state (an error line is rendered) instead of being
// swallowed, and every successful mutation (`saveConventions`,
// `rollbackCognition`, `requestBotRollover`, `createWorkspaceBot`)
// triggers a data refresh.
//
// Hooks default to the host-resolved ones in `web-host.ts`; tests
// inject hook-enforcing fakes through `WebWrapperDeps` (the deps are
// captured by a thin `(props) => Wrapper(props, deps)` component).

import {
  WorkbenchUiContract,
  resolveBridgeContext,
  type BotHeaderView,
  type CognitionPanelView,
  type ConventionsView,
  type WorkbenchBotView,
  type WorkbenchSnapshot,
} from "./contract.ts";
import { messages, resolveWorkbenchLocale, type MessageLocale } from "./messages.ts";
import {
  BotSessionHeader,
  CognitionPanel,
  ConventionsPanel,
  CreateWorkspaceBotModal,
  WorkbenchRailSection,
  createWorkspaceBotInputFromValues,
  initialCreateWorkspaceBotFormState,
  nextCreateWorkspaceBotFormState,
  validateCreateWorkspaceBotForm,
  workbenchCommandHandlers,
  workbenchCommandObjects,
  type CreateWorkspaceBotField,
  type CreateWorkspaceBotFormState,
  type CreateWorkspaceBotFormValues,
  type UiEnv,
} from "./ui.ts";
import {
  elementFactory,
  reactHooks,
  realUseCommand,
  realUseHeld,
  realUseLinks,
  webMessageTitle,
  type ElementFactory,
} from "./web-host.ts";

/**
 * Module-level refresh signal shared by the three wrappers mounted
 * together in one page: each wrapper keeps its own `refreshTick`
 * for its own fetches, so a mutation in one wrapper (e.g. creating
 * a workspace/Bot through the Cmd+K modal) must also tell the
 * others — `WorkbenchRailSectionWrapper` subscribes and refetches
 * its snapshot on every notification, so a just-created workspace
 * appears in the sidebar immediately, without a remount.
 */
const workbenchRefreshListeners = new Set<() => void>();

/** Subscribe to workbench refreshes; returns the unsubscribe function. */
export function subscribeWorkbenchRefresh(listener: () => void): () => void {
  workbenchRefreshListeners.add(listener);
  return () => {
    workbenchRefreshListeners.delete(listener);
  };
}

/** Tell every subscribed wrapper that workbench data changed. */
export function notifyWorkbenchRefresh(): void {
  // Snapshot first: a listener may unsubscribe while being notified.
  for (const listener of [...workbenchRefreshListeners]) {
    listener();
  }
}

/** The callable snapshot of a held UI-bridge reference (`held.plain`). */
export interface HeldUiPlain {
  [method: string]: (args: Record<string, unknown>, ctx: object) => Promise<unknown>;
}

/** Hook overrides for tests; production components use the host-resolved hooks. */
export interface WebWrapperDeps {
  useHeld?: ((contract: unknown, params: unknown, read: readonly string[]) => unknown) | undefined;
  useCommand?: ((cmd: unknown, handler: unknown) => void) | undefined;
  useLinks?: (() => { open?: (target: unknown) => void } | undefined) | undefined;
  useState?: (<T>(initial: T) => [T, (next: T) => void]) | undefined;
  useEffect?: ((run: () => void | (() => void), deps?: readonly unknown[]) => void) | undefined;
  createElement?: ElementFactory | undefined;
  /**
   * Explicit UI locale for deterministic rendering/tests; production
   * (no value) follows the browser language, matching Pi Roam's
   * `Translations` titles so body copy never mixes EN/ZH.
   */
  locale?: MessageLocale | undefined;
}

type UseStateHook = <T>(initial: T) => [T, (next: T) => void];
type UseEffectHook = (run: () => void | (() => void), deps?: readonly unknown[]) => void;

interface WrapperHooks {
  h: ElementFactory;
  useStateHook: UseStateHook;
  useEffectHook: UseEffectHook;
}

/** The `held.plain` snapshot of a ready hold; `null` while loading/unavailable/failed. */
function plainOf(hold: unknown): HeldUiPlain | null {
  const candidate = hold as { kind?: unknown; held?: { plain?: unknown } } | undefined;
  if (candidate?.kind !== "ready") return null;
  const plain = candidate.held?.plain;
  return plain !== null && typeof plain === "object" ? (plain as HeldUiPlain) : null;
}

/** A failed hold's host-refusal text, for display; `null` otherwise. */
function holdErrorText(hold: unknown, locale?: string | null | undefined): string | null {
  const candidate = hold as { kind?: unknown; error?: unknown } | undefined;
  if (candidate?.kind !== "failed") return null;
  return typeof candidate.error === "string" && candidate.error.length > 0
    ? candidate.error
    : messages[resolveWorkbenchLocale(locale)].bridgeHoldFailed;
}

/**
 * One UI-bridge RPC through a captured `held.plain` snapshot. Throws
 * when no snapshot/method is available and propagates RPC errors to
 * the caller (effects/handlers surface them in state) — never swallows.
 */
async function callUi<T>(plain: HeldUiPlain | null, method: string, args: Record<string, unknown>): Promise<T> {
  if (plain === null || typeof plain[method] !== "function") {
    throw new Error(`workbench UI bridge unavailable (${method})`);
  }
  // Member call on the held reference (`this` = plain): never detach
  // `plain[method]` into a bare variable.
  return (await plain[method](args, resolveBridgeContext(undefined))) as T;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

/** The server's "this session is no Bot's" refusal (`botHeader` on a non-Bot session). */
function isUnknownBotSession(error: unknown): boolean {
  return errorText(error).startsWith("Unknown bot session:");
}

/**
 * Resolve this render's state/effect hooks and element factory;
 * `null` when no React hooks exist (headless, never mounted — callers
 * use `ui.ts` directly there). `useHeld` is deliberately NOT resolved
 * here: each wrapper calls it literally at its own top level below.
 */
function resolveWrapperHooks(deps: WebWrapperDeps): WrapperHooks | null {
  const useStateHook = (deps.useState ?? reactHooks.useState) as UseStateHook | undefined;
  const useEffectHook = (deps.useEffect ?? reactHooks.useEffect) as UseEffectHook | undefined;
  if (useStateHook === undefined || useEffectHook === undefined) return null;
  return {
    h: deps.createElement ?? elementFactory,
    useStateHook,
    useEffectHook,
  };
}

/** The visible error line: the latest action/fetch failure, else a failed hold's refusal. */
function visibleError(error: string | null, holdError: string | null): string | null {
  return error ?? holdError;
}

function errorNode(h: ElementFactory, error: string | null): unknown {
  return error === null ? null : h("span", { "data-workbench-error": "" }, error);
}

/** The sidebar body group: snapshot in, grouped workspaces out. */
export function WorkbenchRailSectionWrapper(
  props: { locale?: MessageLocale | undefined } | undefined,
  deps: WebWrapperDeps = {},
): unknown {
  const hooks = resolveWrapperHooks(deps);
  if (hooks === null) return null;
  const { h, useStateHook, useEffectHook } = hooks;
  const locale = resolveWorkbenchLocale(props?.locale ?? deps.locale);
  const m = messages[locale];
  // Top-level `useHeld` (host hook presence is a module constant in a
  // real page, so this runs unconditionally in the same order on every
  // render): `[]` subscribes no state members up front; the ready hold's
  // `held.plain` snapshot is passed into effects/handlers below.
  const useHeldHook = deps.useHeld ?? realUseHeld;
  const hold = useHeldHook === undefined ? undefined : useHeldHook(WorkbenchUiContract, {}, []);
  const plain = plainOf(hold);
  const useLinksHook = deps.useLinks ?? realUseLinks;
  const links: { open?: (target: unknown) => void } | undefined =
    useLinksHook === undefined ? undefined : (useLinksHook() as { open?: (target: unknown) => void } | undefined);
  const openSession =
    links && typeof links.open === "function"
      ? (sessionId: string): void => {
          // Member call on the links holder (`this` = links).
          links.open?.({ kind: "workspace", workspace: sessionId });
        }
      : undefined;
  const [snapshot, setSnapshot] = useStateHook<WorkbenchSnapshot | null>(null);
  const [error, setError] = useStateHook<string | null>(null);
  const [refreshTick, setRefreshTick] = useStateHook(0);
  const [createOpen, setCreateOpen] = useStateHook(false);
  const [createForm, setCreateForm] = useStateHook<CreateWorkspaceBotFormState>(initialCreateWorkspaceBotFormState());
  useEffectHook(() => {
    let live = true;
    void (async () => {
      if (plain === null) return;
      try {
        const next = await callUi<WorkbenchSnapshot>(plain, "workbenchSnapshot", {});
        if (live) {
          setSnapshot(next);
          setError(null);
        }
      } catch (caught) {
        if (live) setError(errorText(caught));
      }
    })();
    return () => {
      live = false;
    };
  }, [plain, refreshTick]);
  // Refresh signal: mutations in the sibling wrappers (Cmd+K modal
  // creation, Bot-header actions) bump this section's tick so the
  // snapshot refetches while it stays mounted; unsubscribed on unmount.
  useEffectHook(() => subscribeWorkbenchRefresh(() => setRefreshTick(refreshTick + 1)), [refreshTick]);
  // Inline creation submit: client validation first (shown inline,
  // form stays open), then the bridge; success collapses + resets
  // the form and refreshes the snapshot, RPC failure stays inline.
  const submitCreate = (values: CreateWorkspaceBotFormValues): void => {
    const problem = validateCreateWorkspaceBotForm(values, locale);
    if (problem !== null) {
      setError(problem);
      return;
    }
    void (async () => {
      try {
        await callUi(plain, "createWorkspaceBot", { input: createWorkspaceBotInputFromValues(values) });
        setError(null);
        setCreateOpen(false);
        setCreateForm(initialCreateWorkspaceBotFormState());
        // Notify (not a local tick): our own subscription refetches,
        // and every other mounted wrapper refreshes too.
        notifyWorkbenchRefresh();
      } catch (caught) {
        setError(errorText(caught));
      }
    })();
  };
  // Unbound-Bot click: initialize its session through the UI bridge,
  // refresh every wrapper, then open the newly bound session; any
  // failure is shown as a readable error line (never swallowed).
  const ensureSession = (botId: string): void => {
    void (async () => {
      try {
        const view = await callUi<WorkbenchBotView>(plain, "ensureBotSession", { botId });
        setError(null);
        notifyWorkbenchRefresh();
        const sessionId = view?.bot?.sessionId;
        if (typeof sessionId === "string" && sessionId.length > 0) {
          openSession?.(sessionId);
        } else {
          setError(m.sessionNotBound);
        }
      } catch (caught) {
        setError(`${m.sessionInitFailed}${errorText(caught)}`);
      }
    })();
  };
  const shownError = visibleError(error, holdErrorText(hold, locale));
  const section = WorkbenchRailSection(
    { snapshot, createOpen, createValues: createForm.values },
    {
      h,
      locale,
      ...(openSession ? { onOpenSession: openSession } : {}),
      onEnsureBotSession: ensureSession,
      onToggleCreateWorkspaceBot: () => setCreateOpen(!createOpen),
      onCreateWorkspaceBotField: (field: CreateWorkspaceBotField, value: string) =>
        setCreateForm(nextCreateWorkspaceBotFormState(createForm, field, value)),
      onSubmitCreateWorkspaceBot: submitCreate,
      onCloseCreateWorkspaceBot: () => setCreateOpen(false),
    },
  );
  if (section === null && shownError === null) return null;
  return h(
    "span",
    { "data-workbench-rail": "" },
    ...(section === null ? [] : [section]),
    ...(shownError === null ? [] : [errorNode(h, shownError)]),
  );
}

/** The Bot session header item's props (host-drawn `SessionParts` header slot). */
export interface BotSessionHeaderWrapperProps {
  readonly session: string;
  readonly conversation?: string | undefined;
  /** Explicit UI locale for this render (overrides deps/browser detection). */
  readonly locale?: MessageLocale | undefined;
}

/**
 * The Bot session header item: part/epoch/usage + "换新段", with the
 * conventions editor and cognition panel below it. `botHeader`
 * resolves only for registered Bot sessions — the server's
 * `Unknown bot session` refusal renders nothing (every non-Bot
 * session), while any other failure is shown as an error line.
 */
export function BotSessionHeaderWrapper(props: BotSessionHeaderWrapperProps, deps: WebWrapperDeps = {}): unknown {
  const hooks = resolveWrapperHooks(deps);
  if (hooks === null) return null;
  const { h, useStateHook, useEffectHook } = hooks;
  const locale = resolveWorkbenchLocale(props.locale ?? deps.locale);
  // Top-level `useHeld` (host hook presence is a module constant in a
  // real page, so this runs unconditionally in the same order on every
  // render): `[]` subscribes no state members up front; the ready hold's
  // `held.plain` snapshot is passed into effects/handlers below.
  const useHeldHook = deps.useHeld ?? realUseHeld;
  const hold = useHeldHook === undefined ? undefined : useHeldHook(WorkbenchUiContract, {}, []);
  const plain = plainOf(hold);
  const [header, setHeader] = useStateHook<BotHeaderView | null>(null);
  const [conventions, setConventions] = useStateHook<ConventionsView | null>(null);
  const [cognition, setCognition] = useStateHook<CognitionPanelView | null>(null);
  const [draft, setDraft] = useStateHook<string | null>(null);
  const [selectedHistory, setSelectedHistory] = useStateHook("");
  const [conventionsOpen, setConventionsOpen] = useStateHook(true);
  const [cognitionOpen, setCognitionOpen] = useStateHook(true);
  const [error, setError] = useStateHook<string | null>(null);
  const [refreshTick, setRefreshTick] = useStateHook(0);
  useEffectHook(() => {
    let live = true;
    void (async () => {
      if (plain === null) return;
      try {
        const nextHeader = await callUi<BotHeaderView>(plain, "botHeader", { sessionId: props.session });
        if (!live) return;
        setHeader(nextHeader);
        setError(null);
        const botId = nextHeader?.botId;
        if (botId) {
          const [nextConventions, nextCognition] = await Promise.all([
            callUi<ConventionsView>(plain, "readConventions", { botId }),
            callUi<CognitionPanelView>(plain, "cognitionPanel", { botId }),
          ]);
          if (!live) return;
          setConventions(nextConventions);
          setCognition(nextCognition);
        }
      } catch (caught) {
        if (!live) return;
        if (isUnknownBotSession(caught)) {
          setHeader(null);
          setConventions(null);
          setCognition(null);
        } else {
          setError(errorText(caught));
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [plain, props.session, refreshTick]);

  // Run one bridge mutation through the captured plain snapshot:
  // success clears the error and refreshes the fetched data; failure
  // is surfaced in state (never swallowed).
  const runAction = (action: () => Promise<unknown>): void => {
    void (async () => {
      try {
        await action();
        setError(null);
        setRefreshTick(refreshTick + 1);
        notifyWorkbenchRefresh();
      } catch (caught) {
        setError(errorText(caught));
      }
    })();
  };
  const rollover = (sessionId: string): void => {
    runAction(() => callUi(plain, "requestBotRollover", { sessionId, reason: "manual" }));
  };
  // The palette's rollover command, mounted here where the session is
  // known — a top-level hook call like every other hook in this file.
  const useCommandHook = deps.useCommand ?? realUseCommand;
  const rolloverCmd = workbenchCommandObjects(webMessageTitle).find(
    (entry) => (entry as { id?: string }).id === "lihui.workbench.rollover",
  );
  if (useCommandHook !== undefined) {
    useCommandHook(rolloverCmd, () => rollover(props.session));
  }

  const shownError = visibleError(error, holdErrorText(hold, locale));
  if (header === null && shownError === null) return null;
  const env: UiEnv = {
    h,
    locale,
    onRollover: rollover,
    onConventionsDraft: (_botId, content) => setDraft(content),
    onSaveConventions: (saveBotId, content) =>
      runAction(async () => {
        await callUi(plain, "saveConventions", { botId: saveBotId, content });
        setDraft(null);
      }),
    onSelectHistory: (_botId, name) => setSelectedHistory(name),
    onRollbackCognition: (rollbackBotId, name) =>
      runAction(async () => {
        await callUi(plain, "rollbackCognition", { botId: rollbackBotId, historyName: name });
        setSelectedHistory("");
      }),
    onCommandRollover: rollover,
    onToggleConventionsPanel: () => setConventionsOpen(!conventionsOpen),
    onToggleCognitionPanel: () => setCognitionOpen(!cognitionOpen),
  };
  const parts: unknown[] = [];
  if (header !== null) {
    parts.push(BotSessionHeader({ session: props.session, header }, env));
  }
  if (conventions) {
    parts.push(
      ConventionsPanel(
        {
          botId: conventions.botId,
          content: conventions.content,
          expanded: conventionsOpen,
          ...(draft === null ? {} : { draft }),
        },
        env,
      ),
    );
  }
  if (cognition) {
    parts.push(
      CognitionPanel(
        {
          panel: cognition,
          expanded: cognitionOpen,
          ...(selectedHistory ? { selectedHistoryName: selectedHistory } : {}),
        },
        env,
      ),
    );
  }
  if (shownError !== null) {
    parts.push(errorNode(h, shownError));
  }
  return h("span", { "data-bot-session-parts": props.session }, ...parts);
}

/**
 * Page-life command handlers: "新建工作区 / 新建 Bot" opens the
 * create form in a centered modal overlay, "编辑约定" opens the
 * conventions editor (for the snapshot's first Bot — per-session
 * editing lives in the header item). The rollover command is
 * session-scoped and mounted by the header wrapper instead.
 */
export function WorkbenchCommandHoldWrapper(
  props: { locale?: MessageLocale | undefined } | undefined,
  deps: WebWrapperDeps = {},
): unknown {
  const hooks = resolveWrapperHooks(deps);
  if (hooks === null) return null;
  const { h, useStateHook, useEffectHook } = hooks;
  const locale = resolveWorkbenchLocale(props?.locale ?? deps.locale);
  // Top-level `useHeld` (host hook presence is a module constant in a
  // real page, so this runs unconditionally in the same order on every
  // render): `[]` subscribes no state members up front; the ready hold's
  // `held.plain` snapshot is passed into effects/handlers below.
  const useHeldHook = deps.useHeld ?? realUseHeld;
  const hold = useHeldHook === undefined ? undefined : useHeldHook(WorkbenchUiContract, {}, []);
  const plain = plainOf(hold);
  const [snapshot, setSnapshot] = useStateHook<WorkbenchSnapshot | null>(null);
  const [conventions, setConventions] = useStateHook<ConventionsView | null>(null);
  // Controlled conventions editor draft: initialized from the loaded
  // content below and bound through `onConventionsDraft`. Without it
  // the panel submits its initial value (regression: Ctrl+K → Edit
  // conventions silently overwrote the file with 0 bytes).
  const [conventionsDraft, setConventionsDraft] = useStateHook<string | null>(null);
  const [panel, setPanel] = useStateHook<"create" | "conventions" | "">("");
  const [createForm, setCreateForm] = useStateHook<CreateWorkspaceBotFormState>(initialCreateWorkspaceBotFormState());
  const [error, setError] = useStateHook<string | null>(null);
  const [refreshTick, setRefreshTick] = useStateHook(0);
  useEffectHook(() => {
    let live = true;
    void (async () => {
      if (plain === null) return;
      try {
        const next = await callUi<WorkbenchSnapshot>(plain, "workbenchSnapshot", {});
        if (live) {
          setSnapshot(next);
          setError(null);
        }
      } catch (caught) {
        if (live) setError(errorText(caught));
      }
    })();
    return () => {
      live = false;
    };
  }, [plain, refreshTick]);
  const firstBotId = snapshot?.workspaces.flatMap((group) => group.bots)[0]?.bot.botId;
  useEffectHook(() => {
    let live = true;
    void (async () => {
      if (plain === null || !firstBotId) return;
      try {
        const next = await callUi<ConventionsView>(plain, "readConventions", { botId: firstBotId });
        if (live) {
          setConventions(next);
          setConventionsDraft(next.content);
        }
      } catch (caught) {
        if (live) setError(errorText(caught));
      }
    })();
    return () => {
      live = false;
    };
  }, [plain, firstBotId, refreshTick]);

  // Escape closes the Cmd+K modal while it is open (listener cleaned
  // up on close/unmount). Structural document typing: the repo
  // tsconfig has no DOM lib, and headless runs have no document.
  useEffectHook(() => {
    if (panel !== "create") return;
    const doc = (globalThis as unknown as {
      document?: {
        addEventListener: (type: string, listener: (event: { key?: string }) => void) => void;
        removeEventListener: (type: string, listener: (event: { key?: string }) => void) => void;
      };
    }).document;
    if (doc === undefined || typeof doc.addEventListener !== "function") return;
    const onKeydown = (event: { key?: string }): void => {
      if (event.key === "Escape") setPanel("");
    };
    doc.addEventListener("keydown", onKeydown);
    return () => {
      doc.removeEventListener("keydown", onKeydown);
    };
  }, [panel]);

  const runAction = (action: () => Promise<unknown>): void => {
    void (async () => {
      try {
        await action();
        setError(null);
        setRefreshTick(refreshTick + 1);
        notifyWorkbenchRefresh();
      } catch (caught) {
        setError(errorText(caught));
      }
    })();
  };
  const handlers = workbenchCommandHandlers({
    h,
    onCommandNewWorkspaceBot: () => setPanel("create"),
    onCommandEditConventions: () => setPanel("conventions"),
  });
  // Page-level palette handlers — top-level hook calls, matched by id.
  const useCommandHook = deps.useCommand ?? realUseCommand;
  const cmds = workbenchCommandObjects(webMessageTitle) as Array<{ id: string }>;
  const byId = new Map(cmds.map((cmd) => [cmd.id, cmd]));
  if (useCommandHook !== undefined) {
    useCommandHook(byId.get("lihui.workbench.new-workspace-bot"), handlers.newWorkspaceBot);
    useCommandHook(byId.get("lihui.workbench.edit-conventions"), handlers.editConventions);
  }

  const shownError = visibleError(error, holdErrorText(hold, locale));
  if (panel === "") {
    return shownError === null ? null : errorNode(h, shownError);
  }
  const env: UiEnv = {
    h,
    locale,
    onConventionsDraft: (_botId, content) => setConventionsDraft(content),
    onSaveConventions: (botId, content) =>
      runAction(() => callUi(plain, "saveConventions", { botId, content: conventionsDraft ?? content })),
  };
  if (panel === "conventions" && conventions) {
    return h(
      "span",
      { "data-workbench-command-hold": "" },
      ConventionsPanel(
        {
          botId: conventions.botId,
          content: conventions.content,
          ...(conventionsDraft === null ? {} : { draft: conventionsDraft }),
        },
        env,
      ),
      ...(shownError === null ? [] : [errorNode(h, shownError)]),
    );
  }
  if (panel === "create") {
    // Modal creation submit: validation errors and RPC failures stay
    // inline in the modal; success closes it, resets the form, and
    // refreshes the snapshot/conventions data.
    const submitCreate = (values: CreateWorkspaceBotFormValues): void => {
      const problem = validateCreateWorkspaceBotForm(values, locale);
      if (problem !== null) {
        setError(problem);
        return;
      }
      void (async () => {
        try {
          await callUi(plain, "createWorkspaceBot", { input: createWorkspaceBotInputFromValues(values) });
          setError(null);
          setPanel("");
          setCreateForm(initialCreateWorkspaceBotFormState());
          setRefreshTick(refreshTick + 1);
          // The sidebar section is a sibling wrapper with its own
          // tick: notify it so the new workspace appears immediately.
          notifyWorkbenchRefresh();
        } catch (caught) {
          setError(errorText(caught));
        }
      })();
    };
    return h(
      "span",
      { "data-workbench-command-hold": "" },
      CreateWorkspaceBotModal(
        { values: createForm.values, error: shownError },
        {
          ...env,
          onCreateWorkspaceBotField: (field: CreateWorkspaceBotField, value: string) =>
            setCreateForm(nextCreateWorkspaceBotFormState(createForm, field, value)),
          onSubmitCreateWorkspaceBot: submitCreate,
          onCloseCreateWorkspaceBot: () => setPanel(""),
        },
      ),
    );
  }
  return shownError === null ? null : errorNode(h, shownError);
}
