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
  type BotRecord,
  type CognitionPanelView,
  type ConventionLayer,
  type ConventionsView,
  type EpisodeEventsView,
  type EventRecord,
  type LayeredConventionsView,
  type WorkbenchBotView,
  type WorkbenchSnapshot,
} from "./contract.ts";
import { messages, resolveWorkbenchLocale, type MessageLocale } from "./messages.ts";
import {
  BotComposerBadge,
  BotSessionHeader,
  slugifyWorkbenchId,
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
  type PendingCheckDraft,
  type UiEnv,
} from "./ui.ts";
import {
  elementFactory,
  reactHooks,
  realUseCommand,
  realUseHeld,
  realUseLinks,
  realUseSessionSide,
  FilesPanePart,
  SessionFrameToken,
  SessionPartsToken,
  TerminalsPanePart,
  WorkbenchMemorySideToken,
  WorkbenchStandaloneContext,
  WorkbenchStandaloneProvider,
  realMainConversationOf,
  realUseContext,
  realUseRegistry,
  workbenchHomeHref,
  workbenchWebIcon,
  webMessageTitle,
  type ElementFactory,
} from "./web-host.ts";
import {
  WorkbenchApp,
  filterWorkbenchPaletteItems,
  initialWorkbenchAppModalValues,
  selectedAgentSession,
  selectedBotView,
  workbenchPaletteItems,
  type WorkbenchAppMode,
  type WorkbenchAppModal,
  type WorkbenchAppModalValues,
  type WorkbenchAppInspTab,
  type WorkbenchAppMemTab,
  type RolloverNoticeView,
  type WorkbenchSelection,
} from "./app-ui.ts";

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
/**
 * Whether this mount sits inside the standalone Workbench App (see
 * `WorkbenchStandaloneContext` in `web-host.ts`): the Bot header item,
 * the memory side pane and the composer badge render `null` there
 * (the app's inspector owns that state; the placed frame must stay a
 * clean transcript + composer). The context value is stable for a
 * mount's lifetime, so reading it top-level and returning `null` when
 * true keeps hook order consistent within the instance.
 */
function readStandaloneContext(deps: WebWrapperDeps): boolean {
  const useContextHook = deps.useContext ?? realUseContext;
  return useContextHook === undefined ? false : useContextHook(WorkbenchStandaloneContext) === true;
}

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

/**
 * Default background live-refresh cadence for the standalone
 * Workbench App's Bot header + cognition panel (PR #17 §1): while a
 * Bot is active the app re-fetches both on this interval so a
 * finished reflection (整理状态 / 立即整理） and header changes appear
 * without a manual reload. Tests may inject a shorter cadence (or
 * stub the global timers) through `WebWrapperDeps`.
 */
export const WORKBENCH_LIVE_REFRESH_INTERVAL_MS = 5000;

/** Hook overrides for tests; production components use the host-resolved hooks. */
export interface WebWrapperDeps {
  useHeld?: ((contract: unknown, params: unknown, read: readonly string[]) => unknown) | undefined;
  useCommand?: ((cmd: unknown, handler: unknown) => void) | undefined;
  useLinks?: (() => { open?: (target: unknown) => void } | undefined) | undefined;
  /** `useContext` override (tests); production uses the host React hook. */
  useContext?: ((context: unknown) => unknown) | undefined;
  /** `useSessionSide` override (tests); production uses the peer hook. */
  useSessionSide?: (() => { open: (token: unknown, value?: unknown, options?: unknown) => void } | undefined) | undefined;
  useState?: (<T>(initial: T) => [T, (next: T) => void]) | undefined;
  useEffect?: ((run: () => void | (() => void), deps?: readonly unknown[]) => void) | undefined;
  createElement?: ElementFactory | undefined;
  /**
   * Explicit UI locale for deterministic rendering/tests; production
   * (no value) follows the browser language, matching Pi Roam's
   * `Translations` titles so body copy never mixes EN/ZH.
   */
  locale?: MessageLocale | undefined;
  /** `useRegistry(SessionParts)` override (native Terminal/Files embedding; tests). */
  useRegistry?: ((token: unknown) => unknown) | undefined;
  /** Placed Coding `SessionFrame` component token for the Chat view. */
  sessionFrameToken?: unknown;
  /** Side-part ids of the native Terminal / Files panes. */
  terminalsPart?: string | undefined;
  filesPart?: string | undefined;
  /** `MainConversationOf` component (Files pane conversation capture). */
  mainConversationOf?: unknown;
  /** Home href override (tests); production uses the peer `homePath`. */
  homeHref?: string | undefined;
  /**
   * Standalone-app live-refresh interval in ms (PR #17 §1); defaults
   * to `WORKBENCH_LIVE_REFRESH_INTERVAL_MS` (5000). `0` or negative
   * disables the background refresh. Tests inject a short cadence or
   * stub the global `setInterval`/`clearInterval`.
   */
  liveRefreshIntervalMs?: number | undefined;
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

/**
 * After a manual rollover request, poll the header a bounded number
 * of times until the worker has executed it (pending clears) so the
 * UI reflects the new part/epoch immediately instead of on the next
 * unrelated refresh. Stops at the first non-pending header; errors
 * end the poll with whatever was last seen (callers surface them).
 */
async function pollHeaderAfterRollover(
  plain: HeldUiPlain | null,
  sessionId: string,
): Promise<BotHeaderView | null> {
  let latest: BotHeaderView | null = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      latest = await callUi<BotHeaderView>(plain, "botHeader", { sessionId });
    } catch {
      return latest;
    }
    if (latest === null || !latest.pendingRollover) return latest;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return latest;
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
  if (readStandaloneContext(deps)) return null;
  // Top-level `useHeld` (host hook presence is a module constant in a
  // real page, so this runs unconditionally in the same order on every
  // render): `[]` subscribes no state members up front; the ready hold's
  // `held.plain` snapshot is passed into effects/handlers below.
  const useHeldHook = deps.useHeld ?? realUseHeld;
  const hold = useHeldHook === undefined ? undefined : useHeldHook(WorkbenchUiContract, {}, []);
  const plain = plainOf(hold);
  const [header, setHeader] = useStateHook<BotHeaderView | null>(null);
  const [layered, setLayered] = useStateHook<LayeredConventionsView | null>(null);
  const [botRecord, setBotRecord] = useStateHook<BotRecord | null>(null);
  const [convLayer, setConvLayer] = useStateHook<ConventionLayer>("bot");
  const [layerDrafts, setLayerDrafts] = useStateHook<Partial<Record<ConventionLayer, string>>>({});
  const [profileDrafts, setProfileDrafts] = useStateHook<{ name?: string; profile?: string }>({});
  const [draftOwnerA] = useStateHook<{ botId: string | null }>({ botId: null });
  const [cognition, setCognition] = useStateHook<CognitionPanelView | null>(null);
  const [selectedHistory, setSelectedHistory] = useStateHook("");
  // PR-12: cognition editor draft, pending-check drafts, timeline expansion.
  const [cognitionDraft, setCognitionDraft] = useStateHook<string | null>(null);
  const [pendingDrafts, setPendingDrafts] = useStateHook<Record<string, PendingCheckDraft>>({});
  const [expandedEpisodeIds, setExpandedEpisodeIds] = useStateHook<readonly number[]>([]);
  const [episodeEventsById, setEpisodeEventsById] = useStateHook<Record<number, EventRecord[]>>({});
  // PR #18 §3: locally-clicked manual reflection for this header's Bot.
  const [reflectionPendingBotId, setReflectionPendingBotId] = useStateHook<string | null>(null);
  const [reflectionPendingRefA] = useStateHook<{ botId: string | null }>({ botId: null });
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
          if (draftOwnerA.botId !== botId) {
            draftOwnerA.botId = botId;
            setLayerDrafts({});
            setProfileDrafts({});
            setConvLayer("bot");
            setCognitionDraft(null);
            setPendingDrafts({});
            setExpandedEpisodeIds([]);
            setEpisodeEventsById({});
          }
          const [nextLayered, nextCognition] = await Promise.all([
            callUi<LayeredConventionsView>(plain, "readLayeredConventions", { botId }),
            callUi<CognitionPanelView>(plain, "cognitionPanel", { botId }),
          ]);
          if (!live) return;
          setLayered(nextLayered);
          setCognition(nextCognition);
          // The snapshot only supplies the profile editor’s saved
          // name/profile — fault-tolerant on purpose: a missing or
          // failing snapshot must never break or hide the conventions
          // panel (it simply renders without the profile block).
          try {
            const nextSnapshot = await callUi<WorkbenchSnapshot>(plain, "workbenchSnapshot", {});
            if (!live) return;
            setBotRecord(
              nextSnapshot.workspaces
                .flatMap((group) => group.bots)
                .find((view) => view.bot.botId === botId)?.bot ?? null,
            );
          } catch {
            // Profile block stays absent; conventions/cognition unaffected.
          }
        }
      } catch (caught) {
        if (!live) return;
        if (isUnknownBotSession(caught)) {
          setHeader(null);
          setLayered(null);
          setBotRecord(null);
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
    // PR-13: request the rollover, then poll until the worker executes
    // it at its next boundary so part/epoch update right away; the
    // refresh below re-reads everything else either way.
    void (async () => {
      try {
        await callUi(plain, "requestBotRollover", { sessionId, reason: "manual" });
        const latest = await pollHeaderAfterRollover(plain, sessionId);
        if (latest !== null) setHeader(latest);
        setError(null);
        setRefreshTick(refreshTick + 1);
        notifyWorkbenchRefresh();
      } catch (caught) {
        setError(errorText(caught));
      }
    })();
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
    onConventionsDraft: (_botId, content) =>
      setLayerDrafts({ ...layerDrafts, [convLayer]: content }),
    onSaveConventions: (saveBotId, content) =>
      runAction(async () => {
        await callUi(plain, "saveLayerConventions", { botId: saveBotId, layer: convLayer, content });
        setLayerDrafts({ ...layerDrafts, [convLayer]: undefined });
      }),
    onConventionLayer: (_botId, layer) => setConvLayer(layer),
    onSaveLayerConventions: (saveBotId, layer, content) =>
      runAction(async () => {
        await callUi(plain, "saveLayerConventions", { botId: saveBotId, layer, content });
        setLayerDrafts({ ...layerDrafts, [layer]: undefined });
      }),
    onBotProfileDraft: (_botId, patch) => setProfileDrafts({ ...profileDrafts, ...patch }),
    onSaveBotProfile: (saveBotId, input) =>
      runAction(async () => {
        await callUi(plain, "updateBotProfile", { botId: saveBotId, name: input.name, profile: input.profile });
        setProfileDrafts({});
      }),
    onSelectHistory: (_botId, name) => setSelectedHistory(name),
    onRollbackCognition: (rollbackBotId, name) =>
      runAction(async () => {
        await callUi(plain, "rollbackCognition", { botId: rollbackBotId, historyName: name });
        setSelectedHistory("");
      }),
    onCognitionDraft: (_botId, content) => setCognitionDraft(content),
    onSaveCognition: (saveBotId, content) =>
      runAction(async () => {
        await callUi(plain, "saveCognition", { botId: saveBotId, content });
        setCognitionDraft(null);
      }),
    onPendingDraft: (_botId, checkId, patch) => {
      const next: PendingCheckDraft = {
        ...pendingDrafts[checkId],
        ...(patch.layer !== undefined ? { layer: patch.layer } : {}),
        ...(patch.text !== undefined ? { text: patch.text } : {}),
      };
      setPendingDrafts({ ...pendingDrafts, [checkId]: next });
    },
    onApprovePendingCheck: (approveBotId, checkId, layer, text) =>
      runAction(async () => {
        await callUi(plain, "resolvePendingCheck", {
          botId: approveBotId,
          checkId,
          action: "approve",
          layer,
          text,
        });
      }),
    onDismissPendingCheck: (dismissBotId, checkId) =>
      runAction(async () => {
        await callUi(plain, "resolvePendingCheck", {
          botId: dismissBotId,
          checkId,
          action: "dismiss",
        });
      }),
    onExpandEpisode: (expandBotId, episodeId) => {
      const expanding = !expandedEpisodeIds.includes(episodeId);
      setExpandedEpisodeIds(
        expanding
          ? [...expandedEpisodeIds, episodeId]
          : expandedEpisodeIds.filter((id) => id !== episodeId),
      );
      if (expanding && episodeEventsById[episodeId] === undefined) {
        void (async () => {
          try {
            const view = await callUi<EpisodeEventsView>(plain, "episodeEvents", {
              botId: expandBotId,
              episodeId: String(episodeId),
            });
            setEpisodeEventsById({ ...episodeEventsById, [episodeId]: view.events });
          } catch (caught) {
            setError(errorText(caught));
          }
        })();
      }
    },
    onRequestReflection: (reflectBotId) => {
      // PR #18 §3: synchronously show 运行中 before any await; clear
      // this Bot's flag when the request settles, then refresh.
      reflectionPendingRefA.botId = reflectBotId;
      setReflectionPendingBotId(reflectBotId);
      void (async () => {
        try {
          await callUi(plain, "requestReflection", { botId: reflectBotId });
          setError(null);
        } catch (caught) {
          setError(errorText(caught));
        } finally {
          if (reflectionPendingRefA.botId === reflectBotId) {
            reflectionPendingRefA.botId = null;
            setReflectionPendingBotId(null);
          }
          setRefreshTick(refreshTick + 1);
          notifyWorkbenchRefresh();
        }
      })();
    },
    onCommandRollover: rollover,
    onToggleConventionsPanel: () => setConventionsOpen(!conventionsOpen),
    onToggleCognitionPanel: () => setCognitionOpen(!cognitionOpen),
  };
  const parts: unknown[] = [];
  if (header !== null) {
    parts.push(BotSessionHeader({ session: props.session, header }, env));
  }
  if (layered) {
    parts.push(
      ConventionsPanel(
        {
          botId: layered.botId,
          content: layered.bot,
          layered,
          layer: convLayer,
          ...(layerDrafts[convLayer] === undefined ? {} : { draft: layerDrafts[convLayer] }),
          expanded: conventionsOpen,
          ...(botRecord !== null
            ? {
                botName: botRecord.name,
                profile: botRecord.role,
                ...(profileDrafts.name === undefined ? {} : { draftName: profileDrafts.name }),
                ...(profileDrafts.profile === undefined ? {} : { draftProfile: profileDrafts.profile }),
              }
            : {}),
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
          cognitionDraft,
          pendingDrafts,
          expandedEpisodeIds,
          episodeEventsById,
          reflectionPending: reflectionPendingBotId === cognition.botId,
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
  const [layered, setLayered] = useStateHook<LayeredConventionsView | null>(null);
  const [convLayer, setConvLayer] = useStateHook<ConventionLayer>("bot");
  // Controlled per-layer conventions drafts (bound through
  // `onConventionsDraft`; absent draft = the layer's saved text, so
  // the panel can never submit a silent empty overwrite — regression:
  // Ctrl+K → Edit conventions silently overwrote the file with 0 bytes).
  const [layerDrafts, setLayerDrafts] = useStateHook<Partial<Record<ConventionLayer, string>>>({});
  const [profileDrafts, setProfileDrafts] = useStateHook<{ name?: string; profile?: string }>({});
  const [draftOwnerB] = useStateHook<{ botId: string | null }>({ botId: null });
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
  const firstBotView = snapshot?.workspaces.flatMap((group) => group.bots)[0];
  const firstBotId = firstBotView?.bot.botId;
  useEffectHook(() => {
    let live = true;
    void (async () => {
      if (plain === null || !firstBotId) return;
      if (draftOwnerB.botId !== firstBotId) {
        draftOwnerB.botId = firstBotId;
        setLayerDrafts({});
        setProfileDrafts({});
        setConvLayer("bot");
      }
      try {
        const next = await callUi<LayeredConventionsView>(plain, "readLayeredConventions", { botId: firstBotId });
        if (live) setLayered(next);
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
    onConventionsDraft: (_botId, content) =>
      setLayerDrafts({ ...layerDrafts, [convLayer]: content }),
    onSaveConventions: (botId, content) =>
      runAction(async () => {
        await callUi(plain, "saveLayerConventions", { botId, layer: convLayer, content });
        setLayerDrafts({ ...layerDrafts, [convLayer]: undefined });
      }),
    onConventionLayer: (_botId, layer) => setConvLayer(layer),
    onSaveLayerConventions: (botId, layer, content) =>
      runAction(async () => {
        await callUi(plain, "saveLayerConventions", { botId, layer, content });
        setLayerDrafts({ ...layerDrafts, [layer]: undefined });
      }),
    onBotProfileDraft: (_botId, patch) => setProfileDrafts({ ...profileDrafts, ...patch }),
    onSaveBotProfile: (botId, input) =>
      runAction(async () => {
        await callUi(plain, "updateBotProfile", { botId, name: input.name, profile: input.profile });
        setProfileDrafts({});
      }),
  };
  if (panel === "conventions" && layered) {
    return h(
      "span",
      { "data-workbench-command-hold": "" },
      ConventionsPanel(
        {
          botId: layered.botId,
          content: layered.bot,
          layered,
          layer: convLayer,
          ...(layerDrafts[convLayer] === undefined ? {} : { draft: layerDrafts[convLayer] }),
          ...(firstBotView !== undefined
            ? {
                botName: firstBotView.bot.name,
                profile: firstBotView.bot.role,
                ...(profileDrafts.name === undefined ? {} : { draftName: profileDrafts.name }),
                ...(profileDrafts.profile === undefined ? {} : { draftProfile: profileDrafts.profile }),
              }
            : {}),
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

/**
 * The memory side entry's command handlers (`sidePart`'s `commands`):
 * mounted by the host's `SessionCommands` in EVERY session view with
 * a side area (the Coding App frame mounts it beside the transcript),
 * drawing nothing. Its one job is mounting the palette's rollover
 * command (`Ctrl+K → Start new segment`) in the session's command
 * scope — so the command exists in a Bot chat immediately, even
 * before the side panel is opened (the header slot that used to
 * mount it is never rendered by the Coding App).
 *
 * The host mounts every side entry's commands in every session, so
 * Bot-only-ness is enforced here: the handler probes `botHeader`
 * first and a non-Bot session (`Unknown bot session`) makes the
 * command a clean no-op — non-Bot coding sessions stay untouched.
 * This component draws nothing by contract, so it has no error
 * surface; a failed probe/rollover simply does not fire (the header
 * wrapper's own button/command remain the visible path).
 */
export function BotSideCommandsWrapper(
  props: {
    readonly session: string;
    readonly conversation?: string | undefined;
    readonly open?: ((value?: unknown, options?: unknown) => void) | undefined;
    readonly locale?: MessageLocale | undefined;
  },
  deps: WebWrapperDeps = {},
): unknown {
  const hooks = resolveWrapperHooks(deps);
  if (hooks === null) return null;
  // Top-level `useHeld` (see the file head): `[]` subscribed members,
  // `held.plain` passed into the command handler below as a value.
  const useHeldHook = deps.useHeld ?? realUseHeld;
  const hold = useHeldHook === undefined ? undefined : useHeldHook(WorkbenchUiContract, {}, []);
  const plain = plainOf(hold);
  const rollover = (): void => {
    void (async () => {
      if (plain === null) return;
      try {
        // Bot-only probe: `botHeader` refuses non-Bot sessions.
        await callUi<BotHeaderView>(plain, "botHeader", { sessionId: props.session });
      } catch {
        return;
      }
      try {
        await callUi(plain, "requestBotRollover", { sessionId: props.session, reason: "manual" });
        // PR-13: wait (bounded) for the worker to execute it so the
        // header the refresh wakes up already shows the new part.
        await pollHeaderAfterRollover(plain, props.session);
        notifyWorkbenchRefresh();
      } catch {
        // Draws nothing by contract: no error surface (see head).
      }
    })();
  };
  // Top-level hook call, like every other hook in this file: the
  // palette's rollover command, scoped to this session view.
  const useCommandHook = deps.useCommand ?? realUseCommand;
  const rolloverCmd = workbenchCommandObjects(webMessageTitle).find(
    (entry) => (entry as { id?: string }).id === "lihui.workbench.rollover",
  );
  if (useCommandHook !== undefined) {
    useCommandHook(rolloverCmd, rollover);
  }
  return null;
}

/** The composer badge's props (host `ComposerButtonProps`, trimmed to what it reads). */
export interface BotComposerBadgeWrapperProps {
  readonly where?: {
    readonly workspace?: string | undefined;
    readonly session?: string | undefined;
    readonly conversation?: string | undefined;
  } | undefined;
  /** Direct session prop (tests/headless); `where.session` wins when both are set. */
  readonly session?: string | undefined;
  /** Explicit UI locale for this render (overrides deps/browser detection). */
  readonly locale?: MessageLocale | undefined;
}

/**
 * The composer badge (`ComposerParts` `below` slot): a compact
 * Part/Epoch/usage pill naming this as a Workbench Bot session the
 * moment the chat opens. Hooks at top level (`useHeld` first, then
 * `useSessionSide`, state, effect): fetches `botHeader` for the
 * composer's session; a non-Bot session (the server's
 * `Unknown bot session` refusal) or a session-less composer
 * (new-session screen) renders nothing — untouched. Pressing the
 * badge opens the memory side panel in this view's area
 * (`useSessionSide().open(token)`); outside a session area
 * (`useSessionSide()` null/unavailable) the press is a safe NO-OP —
 * it never falls back to requesting a rollover (PR #10 polish).
 */
export function BotComposerBadgeWrapper(props: BotComposerBadgeWrapperProps, deps: WebWrapperDeps = {}): unknown {
  const hooks = resolveWrapperHooks(deps);
  if (hooks === null) return null;
  const { h, useStateHook, useEffectHook } = hooks;
  const locale = resolveWorkbenchLocale(props.locale ?? deps.locale);
  if (readStandaloneContext(deps)) return null;
  const sessionId = props.where?.session ?? props.session;
  // Top-level hooks (see the file head): `useHeld` first with `[]`
  // subscribed members, then the session-area opener.
  const useHeldHook = deps.useHeld ?? realUseHeld;
  const hold = useHeldHook === undefined ? undefined : useHeldHook(WorkbenchUiContract, {}, []);
  const plain = plainOf(hold);
  const useSessionSideHook = deps.useSessionSide ?? realUseSessionSide;
  const side: { open: (token: unknown, value?: unknown, options?: unknown) => void } | undefined =
    useSessionSideHook === undefined ? undefined : useSessionSideHook();
  const [header, setHeader] = useStateHook<BotHeaderView | null>(null);
  const [error, setError] = useStateHook<string | null>(null);
  useEffectHook(() => {
    let live = true;
    void (async () => {
      if (plain === null || sessionId === undefined) return;
      try {
        const next = await callUi<BotHeaderView>(plain, "botHeader", { sessionId });
        if (live) {
          setHeader(next);
          setError(null);
        }
      } catch (caught) {
        if (!live) return;
        if (isUnknownBotSession(caught)) {
          setHeader(null);
        } else {
          setError(errorText(caught));
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [plain, sessionId]);
  if (sessionId === undefined) return null;
  const press = (): void => {
    // No session side area (`useSessionSide()` null/unavailable):
    // a safe no-op. The badge must never fall back to requesting a
    // rollover — pressing it only ever opens the memory panel.
    if (side === undefined) return;
    // Member call on the side holder (`this` = side).
    side.open(WorkbenchMemorySideToken);
  };
  const shownError = visibleError(error, holdErrorText(hold, locale));
  if (header === null && shownError === null) return null;
  const env: UiEnv = { h, locale, onComposerPress: press };
  return h(
    "span",
    { "data-bot-composer": sessionId },
    ...(header === null ? [] : [BotComposerBadge({ session: sessionId, header }, env)]),
    ...(shownError === null ? [] : [errorNode(h, shownError)]),
  );
}



// ---------------------------------------------------------------------------
// Standalone Workbench App (PR #10: `lihui.workbench.app`)
// ---------------------------------------------------------------------------

const WORKBENCH_APP_ICONS = [
  "SearchIcon",
  "FolderIcon",
  "AddIcon",
  "CloseIcon",
  "ChevronRightIcon",
  "ArchiveIcon",
  "TerminalIcon",
  "ArrowBackIcon",
  "BoltIcon",
  "DockToRightIcon",
  "ChatBubbleIcon",
  "DescriptionIcon",
  "SmartToyIcon",
  "LayersIcon",
  "VisibilityIcon",
  "CheckIcon",
  "HistoryIcon",
  "MenuBookIcon",
  "InfoIcon",
  "PolicyIcon",
  "AutoAwesomeIcon",
] as const;

/** The `createWorkspaceAgentSession` result the wrapper selects after creation. */
interface CreatedWorkspaceAgentSession {
  sessionRecordId: string;
  workspaceId: string;
  title: string | null;
}

/**
 * Selection shown by the app: the explicit user selection when it still
 * exists in the snapshot, otherwise a derived default (first Bot, else the
 * first Workspace Agent Session, else none). Exported for tests.
 */
export function effectiveWorkbenchSelection(
  snapshot: WorkbenchSnapshot | null,
  selection: WorkbenchSelection,
): WorkbenchSelection {
  if (snapshot === null) return selection;
  if (selection.kind === "bot") {
    for (const group of snapshot.workspaces) {
      if (group.bots.some((view) => view.bot.botId === selection.botId)) return selection;
    }
  } else if (selection.kind === "worker") {
    for (const group of snapshot.workspaces) {
      const view = group.bots.find((candidate) => candidate.bot.botId === selection.botId);
      if (view !== undefined && view.executions.some((exec) => exec.execId === selection.execId)) {
        return selection;
      }
    }
  } else if (selection.kind === "agent") {
    for (const group of snapshot.workspaces) {
      if (group.agentSessions.some((record) => record.sessionRecordId === selection.sessionRecordId)) {
        return selection;
      }
    }
  }
  if (selection.kind === "workspace") {
    for (const group of snapshot.workspaces) {
      if (group.workspace.workspaceId === selection.workspaceId) return selection;
    }
  }
  for (const group of snapshot.workspaces) {
    const first = group.bots[0];
    if (first !== undefined) return { kind: "bot", botId: first.bot.botId };
  }
  for (const group of snapshot.workspaces) {
    const record = group.agentSessions[0];
    if (record !== undefined) {
      return { kind: "agent", workspaceId: record.workspaceId, sessionRecordId: record.sessionRecordId };
    }
  }
  return { kind: "none" };
}

const WORKBENCH_LOCALE_STORAGE_KEY = "lihui.workbench.app-locale";

/** The user's manually chosen app locale from `localStorage`, when available. */
function storedWorkbenchLocale(): MessageLocale | null {
  try {
    const store = (globalThis as { localStorage?: { getItem?: unknown } }).localStorage;
    if (store === undefined || typeof store.getItem !== "function") return null;
    const value = (store.getItem as (key: string) => unknown)(WORKBENCH_LOCALE_STORAGE_KEY);
    return value === "zh" || value === "en" ? value : null;
  } catch {
    return null;
  }
}

/** Persist a manual locale choice (best-effort; headless/SSR-safe). */
function persistWorkbenchLocale(locale: MessageLocale): void {
  try {
    const store = (globalThis as { localStorage?: { setItem?: unknown } }).localStorage;
    if (store === undefined || typeof store.setItem !== "function") return;
    (store.setItem as (key: string, value: string) => void)(WORKBENCH_LOCALE_STORAGE_KEY, locale);
  } catch {
    // Storage unavailable (private mode/headless): the choice still
    // applies for this page life via component state.
  }
}

function detectWorkbenchTheme(): "light" | "dark" {
  try {
    const scope = globalThis as {
      document?: { documentElement?: { dataset?: { theme?: string } } };
      matchMedia?: (query: string) => { matches: boolean };
    };
    const hostTheme = scope.document?.documentElement?.dataset?.theme;
    if (hostTheme === "dark" || hostTheme === "light") return hostTheme;
    if (scope.matchMedia !== undefined && scope.matchMedia("(prefers-color-scheme: dark)").matches) {
      return "dark";
    }
  } catch {
    // Headless/test environments have no host theme; default to light.
  }
  return "light";
}

function uniqueWorkbenchSlug(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return base;
}

function propsLocaleOf(props: unknown): string | undefined {
  if (props === null || typeof props !== "object") return undefined;
  const locale = (props as { locale?: unknown }).locale;
  return typeof locale === "string" ? locale : undefined;
}

/**
 * The standalone Workbench App component (registered via the official
 * `appView` API — see `registerWorkbenchWeb`'s app companion in `ui.ts`).
 * Same hook discipline as the Coding App wrappers: top-level hooks only,
 * `held.plain` passed as a plain value into effects/handlers, Chord member
 * calls preserved. Native Chat/Terminal/Files views are embedded from the
 * host's composed `SessionParts` registry (Chat via the placed
 * `SessionFrame`, Terminal/Files via the `pi.terminals.pane` /
 * `pi.files.pane` side parts); when the peer/entry/session is unavailable
 * the presentational center shows its graceful fallback panel instead.
 */
export function WorkbenchAppWrapper(props: unknown, deps: WebWrapperDeps = {}): unknown {
  const hooks = resolveWrapperHooks(deps);
  if (hooks === null) return null;
  const { h, useStateHook, useEffectHook } = hooks;
  const explicitLocale = propsLocaleOf(props) ?? deps.locale;
  const [locale, setLocale] = useStateHook<MessageLocale>(
    explicitLocale !== undefined
      ? resolveWorkbenchLocale(explicitLocale)
      : (storedWorkbenchLocale() ?? resolveWorkbenchLocale()),
  );
  const m = messages[locale];
  const useHeldHook = deps.useHeld ?? realUseHeld;
  const hold = useHeldHook === undefined ? undefined : useHeldHook(WorkbenchUiContract, {}, []);
  const plain = plainOf(hold);
  const useRegistryHook = deps.useRegistry ?? realUseRegistry;
  // Composed `SessionParts` entries (host hook, top-level). Absent in
  // headless/test rendering without an injected registry → fallback views.
  const composedParts: unknown =
    useRegistryHook === undefined ? undefined : useRegistryHook(SessionPartsToken);
  const partEntries: readonly { slot?: unknown; part?: unknown; component?: unknown }[] =
    Array.isArray(composedParts)
      ? (composedParts as { slot?: unknown; part?: unknown; component?: unknown }[])
      : [];

  const [snapshot, setSnapshot] = useStateHook<WorkbenchSnapshot | null>(null);
  const [search, setSearch] = useStateHook("");
  const [wsFilter, setWsFilter] = useStateHook<string | null>(null);
  const [showBotSessions, setShowBotSessions] = useStateHook(true);
  const [expandedBots, setExpandedBots] = useStateHook<readonly string[]>([]);
  const [selection, setSelection] = useStateHook<WorkbenchSelection>({ kind: "none" });
  const [mode, setMode] = useStateHook<WorkbenchAppMode>("chat");
  const [inspTab, setInspTab] = useStateHook<WorkbenchAppInspTab>("tasks");
  const [memTab, setMemTab] = useStateHook<WorkbenchAppMemTab>("cog");
  const [inspectorOpen, setInspectorOpen] = useStateHook(true);
  const [theme, setTheme] = useStateHook<"light" | "dark">(detectWorkbenchTheme());
  const [header, setHeader] = useStateHook<BotHeaderView | null>(null);
  const [conventions, setConventions] = useStateHook<ConventionsView | null>(null);
  const [layered, setLayered] = useStateHook<LayeredConventionsView | null>(null);
  const [conventionLayer, setConventionLayer] = useStateHook<ConventionLayer>("bot");
  // Per-layer conventions drafts (absent = that layer's saved text).
  const [layerDrafts, setLayerDrafts] = useStateHook<Partial<Record<ConventionLayer, string>>>({});
  const [profileNameDraft, setProfileNameDraft] = useStateHook<string | null>(null);
  const [profileDraft, setProfileDraft] = useStateHook<string | null>(null);
  // Scratch owner of the conventions drafts (mutated in the memory effect;
  // never setState'd, so it never re-renders): drafts are cleared only
  // when this owner stops matching the selected Bot.
  const [draftOwner] = useStateHook<{ botId: string | null }>({ botId: null });
  const [cognition, setCognition] = useStateHook<CognitionPanelView | null>(null);
  const [selectedHistoryName, setSelectedHistoryName] = useStateHook("");
  const [pendingChecksDone, setPendingChecksDone] = useStateHook<readonly string[]>([]);
  // PR-12: cognition draft, pending-check drafts, timeline expansion cache.
  const [cognitionDraft, setCognitionDraft] = useStateHook<string | null>(null);
  // PR #16: cognition view/edit toggle (view mode by default).
  const [editingCognition, setEditingCognition] = useStateHook(false);
  // PR #17 §1: latest editing/draft snapshot for the background live
  // refresh, which must never clobber an in-progress cognitionDraft.
  // Mutated during render (like `draftOwner` below); never setState'd.
  const [liveRefreshGuard] = useStateHook<{
    editingCognition: boolean;
    cognitionDraft: string | null;
    cognitionCurrent: string;
  }>({ editingCognition: false, cognitionDraft: null, cognitionCurrent: "" });
  // PR #18 §3: locally-clicked manual reflection (synchronous 运行中
  // until the request settles), per Bot; the ref mirrors it for
  // identity-checked clearing in async completions.
  const [reflectionPendingBotId, setReflectionPendingBotId] = useStateHook<string | null>(null);
  const [reflectionPendingRef] = useStateHook<{ botId: string | null }>({ botId: null });
  const [pendingDrafts, setPendingDrafts] = useStateHook<Record<string, PendingCheckDraft>>({});
  const [expandedEpisodeIds, setExpandedEpisodeIds] = useStateHook<readonly number[]>([]);
  const [episodeEventsById, setEpisodeEventsById] = useStateHook<Record<number, EventRecord[]>>({});
  const [handoffBotId, setHandoffBotId] = useStateHook("");
  const [confirmingArchiveFor, setConfirmingArchiveFor] = useStateHook<string | null>(null);
  // PR #19: armed sub-agent archive confirmation (one card at a time)
  // and the tasks panel's archived-section expansion (wrapper-owned so
  // 5s live-refresh ticks never reset either).
  const [confirmingArchiveExecId, setConfirmingArchiveExecId] = useStateHook<string | null>(null);
  const [archivedTasksExpanded, setArchivedTasksExpanded] = useStateHook(false);
  const [paletteOpen, setPaletteOpen] = useStateHook(false);
  const [paletteQuery, setPaletteQuery] = useStateHook("");
  const [paletteHighlight, setPaletteHighlight] = useStateHook(0);
  const [modal, setModal] = useStateHook<WorkbenchAppModal>(null);
  const [modalValues, setModalValues] = useStateHook<WorkbenchAppModalValues>(initialWorkbenchAppModalValues);
  const [error, setError] = useStateHook<string | null>(null);
  const [notice, setNotice] = useStateHook<string | null>(null);
  const [rolloverNotice, setRolloverNotice] = useStateHook<RolloverNoticeView | null>(null);
  const [mainConversation, setMainConversation] = useStateHook<string | undefined>(undefined);
  const [refreshTick, setRefreshTick] = useStateHook(0);

  const effectiveSelection = effectiveWorkbenchSelection(snapshot, selection);
  const botView = selectedBotView(snapshot, effectiveSelection);
  const agentSel = selectedAgentSession(snapshot, effectiveSelection);
  const agentRecord = agentSel?.record ?? null;

  useEffectHook(() => {
    let live = true;
    void (async () => {
      if (plain === null) return;
      try {
        const next = await callUi<WorkbenchSnapshot>(plain, "workbenchSnapshot", {});
        if (!live) return;
        setSnapshot(next);
        setError(null);
      } catch (caught) {
        if (live) setError(errorText(caught));
      }
    })();
    const unsubscribe = subscribeWorkbenchRefresh(() => {
      setRefreshTick(refreshTick + 1);
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [plain, refreshTick]);

  // Bot header / conventions / cognition for the selected Bot (or a Worker
  // session's source Bot), mirroring the side panel. Independent Workspace
  // Agent Sessions never enter this effect (no Bot memory attached).
  const memoryBotId = botView?.bot.botId ?? null;
  const memorySessionId = botView?.bot.sessionId ?? null;
  liveRefreshGuard.editingCognition = editingCognition;
  liveRefreshGuard.cognitionDraft = cognitionDraft;
  liveRefreshGuard.cognitionCurrent = cognition?.current ?? "";
  useEffectHook(() => {
    // Clear the conventions/profile drafts ONLY when the selected Bot
    // changes (or a save succeeds): a background `refreshTick` re-runs
    // this effect with the same Bot and must never overwrite text the
    // user is actively typing.
    if (draftOwner.botId !== memoryBotId) {
      draftOwner.botId = memoryBotId;
      setLayerDrafts({});
      setProfileNameDraft(null);
      setProfileDraft(null);
      setConventionLayer("bot");
      setCognitionDraft(null);
      setEditingCognition(false);
      setPendingDrafts({});
      setExpandedEpisodeIds([]);
      setEpisodeEventsById({});
    }
    let live = true;
    void (async () => {
      if (plain === null || memoryBotId === null) {
        setHeader(null);
        setConventions(null);
        setLayered(null);
        setCognition(null);
        return;
      }
      try {
        const [nextLayered, nextCognition] = await Promise.all([
          callUi<LayeredConventionsView>(plain, "readLayeredConventions", { botId: memoryBotId }),
          callUi<CognitionPanelView>(plain, "cognitionPanel", { botId: memoryBotId }),
        ]);
        if (!live) return;
        setLayered(nextLayered);
        setConventions({ botId: nextLayered.botId, content: nextLayered.bot });
        setCognition(nextCognition);
        if (memorySessionId !== null) {
          const nextHeader = await callUi<BotHeaderView>(plain, "botHeader", { sessionId: memorySessionId });
          if (live) setHeader(nextHeader ?? null);
        } else {
          setHeader(null);
        }
      } catch (caught) {
        if (live) setError(errorText(caught));
      }
    })();
    return () => {
      live = false;
    };
  }, [plain, memoryBotId, memorySessionId, refreshTick]);

  // PR #17 §1: lightweight background live refresh while a Bot is
  // active, so `botHeader` (part/epoch/usage/model) and
  // `cognitionPanel` (reflection status, episodes) stay current
  // without a manual reload. Ticks are skipped while the document is
  // hidden and while a previous tick is still in flight; transient
  // failures are swallowed without clearing existing state. The
  // interval is torn down on unmount and whenever the active Bot (or
  // its session) changes. Crucially, a tick NEVER overwrites an
  // in-progress `cognitionDraft` while `editingCognition` is true:
  // when the user has typed, the draft already wins over the refreshed
  // panel; when they have only opened the editor (draft still null,
  // textarea falling back to `cognition.current`), the draft is first
  // pinned to the text on screen so the refresh cannot change it.
  useEffectHook(() => {
    const intervalMs = deps.liveRefreshIntervalMs ?? WORKBENCH_LIVE_REFRESH_INTERVAL_MS;
    if (plain === null || memoryBotId === null || !(intervalMs > 0)) return undefined;
    let live = true;
    let inFlight = false;
    const tick = async (): Promise<void> => {
      if (!live || inFlight) return;
      const document = (globalThis as unknown as { document?: { hidden?: unknown } }).document;
      if (typeof document !== "undefined" && document.hidden) return;
      inFlight = true;
      try {
        const jobs: Promise<void>[] = [
          callUi<CognitionPanelView>(plain, "cognitionPanel", { botId: memoryBotId }).then(
            (nextCognition) => {
              if (!live) return;
              if (liveRefreshGuard.editingCognition && liveRefreshGuard.cognitionDraft === null) {
                setCognitionDraft(liveRefreshGuard.cognitionCurrent);
              }
              // PR #18 §3: while a locally-clicked reflection for this
              // Bot is pending, a stale non-running polled status must
              // never replace the displayed 运行中.
              if (
                reflectionPendingRef.botId === memoryBotId &&
                nextCognition?.reflectionStatus !== undefined &&
                nextCognition.reflectionStatus.status !== "running"
              ) {
                setCognition({
                  ...nextCognition,
                  reflectionStatus: {
                    ...nextCognition.reflectionStatus,
                    status: "running",
                    reason: "Reflection in progress",
                  },
                });
                return;
              }
              setCognition(nextCognition);
            },
          ),
          // PR #18 §5.3: refresh the 任务 tab executions too — never
          // touching selection or edit drafts (snapshot state only).
          callUi<WorkbenchSnapshot>(plain, "workbenchSnapshot", {}).then((nextSnapshot) => {
            if (live) setSnapshot(nextSnapshot);
          }),
        ];
        if (memorySessionId !== null) {
          jobs.push(
            callUi<BotHeaderView>(plain, "botHeader", { sessionId: memorySessionId }).then(
              (nextHeader) => {
                if (live) setHeader(nextHeader ?? null);
              },
            ),
          );
        }
        await Promise.allSettled(jobs);
      } finally {
        inFlight = false;
      }
    };
    const handle = globalThis.setInterval(() => {
      void tick();
    }, intervalMs);
    // Node timers can be unref'd so a leaked/headless interval never
    // keeps a process alive on its own; browser handles are numbers.
    (handle as unknown as { unref?: () => void }).unref?.();
    return () => {
      live = false;
      globalThis.clearInterval(handle);
    };
  }, [plain, memoryBotId, memorySessionId]);

  const refresh = (): void => {
    setRefreshTick(refreshTick + 1);
  };

  const runGuarded = async (run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (caught) {
      setError(errorText(caught));
    }
  };

  const findBotView = (botId: string): WorkbenchBotView | null => {
    if (snapshot === null) return null;
    for (const group of snapshot.workspaces) {
      const found = group.bots.find((view) => view.bot.botId === botId);
      if (found !== undefined) return found;
    }
    return null;
  };

  const selectBot = (botId: string): void => {
    setEditingCognition(false);
    setConfirmingArchiveFor(null);
    setConfirmingArchiveExecId(null);
    const view = findBotView(botId);
    if (view === null) return;
    if (view.bot.sessionId === null) {
      // Auto-initialize the Bot's main session (mirrors the Coding rail).
      void runGuarded(async () => {
        await callUi(plain, "ensureBotSession", { botId });
        setSelection({ kind: "bot", botId });
        refresh();
      });
      return;
    }
    setSelection({ kind: "bot", botId });
  };

  const selectAgentByRecord = (sessionRecordId: string): void => {
    setEditingCognition(false);
    // PR #20: switching to a Workspace Agent session must also drop
    // any armed archive confirmation (sub-agent and Agent-session
    // alike), exactly like `selectBot`/`onSelectWorker` — otherwise
    // a stale armed confirmation resurfaces if selection falls back
    // to a Bot whose task card still shows it.
    setConfirmingArchiveExecId(null);
    setConfirmingArchiveFor(null);
    setSelection({ kind: "agent", workspaceId: agentRecord?.workspaceId ?? "", sessionRecordId });
    // Resolve the owning workspace from the snapshot (selection carries it
    // for breadcrumb/context; `selectedAgentSession` matches by record id).
    if (snapshot !== null) {
      for (const group of snapshot.workspaces) {
        if (group.agentSessions.some((record) => record.sessionRecordId === sessionRecordId)) {
          setSelection({
            kind: "agent",
            workspaceId: group.workspace.workspaceId,
            sessionRecordId,
          });
          return;
        }
      }
    }
  };

  const openMode = (next: WorkbenchAppMode): void => {
    setMode(next);
    setMainConversation(undefined);
  };

  const isAbsoluteDir = (dir: string): boolean => dir.startsWith("/") || dir.startsWith("~");

  const submitModal = (): void => {
    if (modal === null || snapshot === null) return;
    if (modal.kind === "newWorkspace") {
      const name = modalValues.workspaceName.trim();
      const dir = modalValues.workspaceDir.trim();
      if (name === "" || dir === "") return;
      if (!isAbsoluteDir(dir)) {
        setError(m.errAbsolutePath);
        return;
      }
      if (snapshot.workspaces.some((group) => group.workspace.name === name)) {
        setError(m.errDuplicateWorkspace);
        return;
      }
      const workspaceId = uniqueWorkbenchSlug(
        slugifyWorkbenchId(name),
        new Set(snapshot.workspaces.map((group) => group.workspace.workspaceId)),
      );
      void runGuarded(async () => {
        await callUi(plain, "createWorkspace", { input: { workspaceId, name, dir } });
        setNotice(`${m.createdWorkspace} ${name}`);
        setModal(null);
        setModalValues(initialWorkbenchAppModalValues);
        setSelection({ kind: "workspace", workspaceId });
        setWsFilter(workspaceId);
        refresh();
      });
      return;
    }
    if (modal.kind === "newBot") {
      const botName = modalValues.botName.trim();
      if (botName === "") return;
      const allBots = snapshot.workspaces.flatMap((group) => group.bots);
      if (allBots.some((view) => view.bot.name === botName)) {
        setError(m.errDuplicateBot);
        return;
      }
      const botId = uniqueWorkbenchSlug(
        slugifyWorkbenchId(botName),
        new Set(allBots.map((view) => view.bot.botId)),
      );
      if (modal.mode === "existing") {
        const workspaceId =
          modalValues.workspacePick || snapshot.workspaces[0]?.workspace.workspaceId || "";
        if (workspaceId === "") return;
        const profile = modalValues.botProfile.trim();
        void runGuarded(async () => {
          await callUi(plain, "createBot", {
            input: { bot: { botId, name: botName, workspaceId, ...(profile.length > 0 ? { role: profile } : {}) } },
          });
          setNotice(`${m.createdBot} ${botName}`);
          setModal(null);
          setSelection({ kind: "bot", botId });
          refresh();
        });
        return;
      }
      const wsName = modalValues.workspaceName.trim();
      const dir = modalValues.workspaceDir.trim();
      if (wsName === "" || dir === "") return;
      if (!isAbsoluteDir(dir)) {
        setError(m.errAbsolutePath);
        return;
      }
      if (snapshot.workspaces.some((group) => group.workspace.name === wsName)) {
        setError(m.errDuplicateWorkspace);
        return;
      }
      const workspaceId = uniqueWorkbenchSlug(
        slugifyWorkbenchId(wsName),
        new Set(snapshot.workspaces.map((group) => group.workspace.workspaceId)),
      );
      const profile = modalValues.botProfile.trim();
      void runGuarded(async () => {
        await callUi(plain, "createBot", {
          input: {
            bot: { botId, name: botName, workspaceId, ...(profile.length > 0 ? { role: profile } : {}) },
            workspace: { workspaceId, name: wsName, dir },
          },
        });
        setNotice(`${m.createdBot} ${botName}`);
        setModal(null);
        setSelection({ kind: "bot", botId });
        refresh();
      });
      return;
    }
    const workspaceId = modal.workspaceId;
    const title = modalValues.sessionTitle.trim();
    void runGuarded(async () => {
      const created = (await callUi(plain, "createWorkspaceAgentSession", {
        input: { workspaceId, title: title === "" ? null : title },
      })) as CreatedWorkspaceAgentSession | null;
      if (created !== null) {
        setNotice(created.title !== null ? `${m.createdSession}: ${created.title}` : m.createdSession);
        setSelection({ kind: "agent", workspaceId, sessionRecordId: created.sessionRecordId });
      }
      setModal(null);
      setModalValues(initialWorkbenchAppModalValues);
      refresh();
    });
  };

  const setLocaleAndPersist = (next: MessageLocale): void => {
    setLocale(next);
    persistWorkbenchLocale(next);
  };

  const saveConventions = (botId: string, content: string): void => {
    void runGuarded(async () => {
      await callUi(plain, "saveLayerConventions", { botId, layer: conventionLayer, content });
      setLayerDrafts({ ...layerDrafts, [conventionLayer]: undefined });
      refresh();
    });
  };

  const saveBotProfile = (botId: string, input: { name?: string; profile?: string }): void => {
    void runGuarded(async () => {
      await callUi(plain, "updateBotProfile", { botId, name: input.name, profile: input.profile });
      setProfileNameDraft(null);
      setProfileDraft(null);
      setNotice(m.profileUpdated);
      refresh();
    });
  };

  const rollbackCognition = (botId: string, historyName: string): void => {
    if (historyName === "") return;
    void runGuarded(async () => {
      await callUi(plain, "rollbackCognition", { botId, historyName });
      setNotice(m.rolledBackMsg);
      setSelectedHistoryName("");
      refresh();
    });
  };

  const saveCognitionManual = (botId: string, content: string): void => {
    void runGuarded(async () => {
      await callUi(plain, "saveCognition", { botId, content });
      setEditingCognition(false);
      setCognitionDraft(null);
      setNotice(m.cognitionSavedMsg);
      refresh();
    });
  };

  const resolvePendingCheckAction = (
    botId: string,
    checkId: string,
    action: "approve" | "dismiss",
    layer?: ConventionLayer,
    text?: string,
  ): void => {
    void runGuarded(async () => {
      await callUi(plain, "resolvePendingCheck", {
        botId,
        checkId,
        action,
        ...(layer !== undefined ? { layer } : {}),
        ...(text !== undefined ? { text } : {}),
      });
      refresh();
    });
  };

  const expandEpisode = (botId: string, episodeId: number): void => {
    const expanding = !expandedEpisodeIds.includes(episodeId);
    setExpandedEpisodeIds(
      expanding ? [...expandedEpisodeIds, episodeId] : expandedEpisodeIds.filter((id) => id !== episodeId),
    );
    if (expanding && episodeEventsById[episodeId] === undefined) {
      void runGuarded(async () => {
        const view = await callUi<EpisodeEventsView>(plain, "episodeEvents", {
          botId,
          episodeId: String(episodeId),
        });
        setEpisodeEventsById({ ...episodeEventsById, [episodeId]: view.events });
      });
    }
  };

  const requestReflectionNow = (botId: string): void => {
    // PR #18 §3: synchronously show 运行中 for this Bot (disabled
    // button) before any await; clear only this Bot's flag when the
    // request settles, then refresh the polled data.
    reflectionPendingRef.botId = botId;
    setReflectionPendingBotId(botId);
    void (async () => {
      try {
        await callUi(plain, "requestReflection", { botId });
        setError(null);
      } catch (caught) {
        setError(errorText(caught));
      } finally {
        if (reflectionPendingRef.botId === botId) {
          reflectionPendingRef.botId = null;
          setReflectionPendingBotId(null);
        }
        refresh();
      }
    })();
  };

  const requestRollover = (sessionId: string): void => {
    void runGuarded(async () => {
      const previousPart = header?.part ?? null;
      await callUi(plain, "requestBotRollover", { sessionId, reason: "manual" });
      // PR-13: poll until the worker executes the rollover, then
      // report the FRESH part/epoch (never the pre-rollover values);
      // while it is still queued the notice says so honestly.
      const latest = await pollHeaderAfterRollover(plain, sessionId);
      // QA Round 1 P2-4: store structured status, never a rendered
      // string — the catalog renders it in the CURRENT locale.
      if (latest !== null && !latest.pendingRollover && (previousPart === null || latest.part > previousPart)) {
        setRolloverNotice({ kind: "done", part: latest.part, epoch: latest.epoch });
      } else if (latest !== null && latest.pendingRollover) {
        setRolloverNotice({ kind: "pending" });
      } else {
        setRolloverNotice({ kind: "doneGeneric" });
      }
      refresh();
    });
  };

  const cancelDelegation = (botId: string, execId: string): void => {
    void runGuarded(async () => {
      await callUi(plain, "cancelDelegation", { botId, execId });
      refresh();
    });
  };

  /** PR #19: first tap on a terminal task card's Archive button arms the inline confirmation (no RPC yet). */
  const requestArchiveDelegation = (botId: string, execId: string): void => {
    void botId;
    setConfirmingArchiveExecId(execId);
  };

  const cancelArchiveDelegation = (): void => {
    setConfirmingArchiveExecId(null);
  };

  /** PR #19: confirmed sub-agent archive — refresh the snapshot, keep the view. */
  const confirmArchiveDelegation = (botId: string, execId: string): void => {
    void runGuarded(async () => {
      await callUi(plain, "archiveDelegation", { botId, execId });
      setNotice(m.delegationArchived);
      setConfirmingArchiveExecId(null);
      refresh();
    });
  };

  /** First tap on 归档会话 only arms the in-app confirmation (no RPC yet). */
  const requestArchiveAgent = (sessionRecordId: string): void => {
    setConfirmingArchiveFor(sessionRecordId);
  };

  const cancelArchiveAgent = (): void => {
    setConfirmingArchiveFor(null);
  };

  /**
   * Confirmed archive: archive the record, then STAY in its workspace —
   * select the next remaining active Agent Session there, or that
   * workspace's empty/overview state — and reset the centre tab to Chat.
   */
  const confirmArchiveAgent = (sessionRecordId: string): void => {
    void runGuarded(async () => {
      await callUi(plain, "archiveWorkspaceAgentSession", { sessionRecordId });
      setNotice(m.archivedSession);
      setConfirmingArchiveFor(null);
      const group = snapshot?.workspaces.find((candidate) =>
        candidate.agentSessions.some((record) => record.sessionRecordId === sessionRecordId),
      );
      const workspaceId = group?.workspace.workspaceId ?? agentRecord?.workspaceId ?? null;
      const remaining = group?.agentSessions.find(
        (record) => record.sessionRecordId !== sessionRecordId && record.status === "active",
      );
      if (workspaceId !== null && remaining !== undefined) {
        setSelection({ kind: "agent", workspaceId, sessionRecordId: remaining.sessionRecordId });
      } else if (workspaceId !== null) {
        setSelection({ kind: "workspace", workspaceId });
        setWsFilter(workspaceId);
      } else {
        setSelection({ kind: "none" });
      }
      setMode("chat");
      setMainConversation(undefined);
      refresh();
    });
  };

  const selectWorkspace = (workspaceId: string): void => {
    setEditingCognition(false);
    setConfirmingArchiveFor(null);
    setConfirmingArchiveExecId(null);
    setSelection({ kind: "workspace", workspaceId });
    setWsFilter(workspaceId);
  };

  const handOffAgent = (sessionRecordId: string, botId: string | null): void => {
    void runGuarded(async () => {
      const result = (await callUi(plain, "handOffAgentSessionToBot", {
        sessionRecordId,
        botId,
      })) as { botId?: unknown; botName?: unknown } | null;
      const resultBotId = typeof result?.botId === "string" ? result.botId : (botId ?? "");
      const resultBotName = typeof result?.botName === "string" ? result.botName : "";
      setNotice(resultBotName === "" ? m.handedOffTo : `${m.handedOffTo} ${resultBotName}`);
      if (resultBotId !== "") setSelection({ kind: "bot", botId: resultBotId });
      refresh();
    });
  };

  const allPaletteItems = workbenchPaletteItems(snapshot, effectiveSelection, { locale });
  const paletteItems = filterWorkbenchPaletteItems(allPaletteItems, paletteQuery);

  const runPaletteItem = (id: string): void => {
    setPaletteOpen(false);
    setPaletteQuery("");
    setPaletteHighlight(0);
    if (id === "new-workspace") {
      setModal({ kind: "newWorkspace" });
      setModalValues(initialWorkbenchAppModalValues);
    } else if (id === "new-bot") {
      setModal({ kind: "newBot", mode: snapshot !== null && snapshot.workspaces.length > 0 ? "existing" : "new" });
      setModalValues({
        ...initialWorkbenchAppModalValues,
        workspacePick: snapshot?.workspaces[0]?.workspace.workspaceId ?? "",
      });
    } else if (id === "toggle-bot-sessions") {
      setShowBotSessions(!showBotSessions);
    } else if (id === "toggle-locale") {
      setLocaleAndPersist(locale === "zh" ? "en" : "zh");
    } else if (id === "toggle-theme") {
      setTheme(theme === "dark" ? "light" : "dark");
    } else if (id === "toggle-inspector") {
      setInspectorOpen(!inspectorOpen);
    } else if (id === "edit-conventions") {
      setInspectorOpen(true);
      setInspTab("memory");
      setEditingCognition(false);
      setMemTab("conv");
    } else if (id === "open-tasks" || id === "open-memory" || id === "open-session") {
      setInspectorOpen(true);
      setInspTab(id === "open-tasks" ? "tasks" : id === "open-memory" ? "memory" : "session");
    } else if (id === "new-agent-session") {
      const target =
        agentRecord?.workspaceId ?? snapshot?.workspaces[0]?.workspace.workspaceId ?? null;
      if (target !== null) {
        setModal({ kind: "newAgentSession", workspaceId: target });
        setModalValues(initialWorkbenchAppModalValues);
      } else {
        setModal({ kind: "newWorkspace" });
        setModalValues(initialWorkbenchAppModalValues);
      }
    } else if (id.startsWith("bot:")) {
      selectBot(id.slice("bot:".length));
    } else if (id.startsWith("agent:")) {
      selectAgentByRecord(id.slice("agent:".length));
    } else if (id.startsWith("workspace:")) {
      selectWorkspace(id.slice("workspace:".length));
    }
  };

  useEffectHook(() => {
    const doc = (globalThis as { document?: { addEventListener?: unknown; removeEventListener?: unknown } }).document;
    if (doc === undefined || typeof doc.addEventListener !== "function" || typeof doc.removeEventListener !== "function") {
      return undefined;
    }
    const add = doc.addEventListener.bind(doc) as (type: string, handler: (e: never) => void) => void;
    const remove = doc.removeEventListener.bind(doc) as (type: string, handler: (e: never) => void) => void;
    const handler = (event: {
      key: string;
      ctrlKey?: boolean;
      metaKey?: boolean;
      preventDefault?: () => void;
    }): void => {
      const mod = event.ctrlKey === true || event.metaKey === true;
      if (mod && event.key.toLowerCase() === "k") {
        event.preventDefault?.();
        setPaletteOpen(!paletteOpen);
        setPaletteHighlight(0);
        return;
      }
      if (!paletteOpen) return;
      if (event.key === "Escape") {
        setPaletteOpen(false);
        setPaletteQuery("");
      } else if (event.key === "ArrowDown") {
        event.preventDefault?.();
        if (paletteItems.length > 0) setPaletteHighlight((paletteHighlight + 1) % paletteItems.length);
      } else if (event.key === "ArrowUp") {
        event.preventDefault?.();
        if (paletteItems.length > 0) {
          setPaletteHighlight((paletteHighlight - 1 + paletteItems.length) % paletteItems.length);
        }
      } else if (event.key === "Enter") {
        const item = paletteItems[paletteHighlight] ?? paletteItems[0];
        if (item !== undefined) runPaletteItem(item.id);
      }
    };
    add("keydown", handler as never);
    return () => remove("keydown", handler as never);
  }, [paletteOpen, paletteItems, paletteHighlight, snapshot, showBotSessions, theme, inspectorOpen]);

  // -- native Pi Roam views (Chat / Terminal / Files) -------------------------

  let nativeSessionId: string | null = null;
  if (effectiveSelection.kind === "agent") {
    nativeSessionId = agentRecord?.sessionId ?? null;
  } else if (effectiveSelection.kind === "worker" && botView !== null) {
    const exec = botView.executions.find((candidate) => candidate.execId === effectiveSelection.execId);
    nativeSessionId = exec?.execSession ?? null;
  } else {
    nativeSessionId = botView?.bot.sessionId ?? null;
  }

  let nativeView: unknown = null;
  if (nativeSessionId !== null) {
    if (mode === "chat") {
      const frameToken = deps.sessionFrameToken ?? SessionFrameToken;
      if (frameToken !== null && frameToken !== undefined) {
        nativeView = h(frameToken as never, { session: nativeSessionId, key: nativeSessionId });
      }
    } else {
      const part = mode === "terminal" ? (deps.terminalsPart ?? TerminalsPanePart) : (deps.filesPart ?? FilesPanePart);
      const entry = partEntries.find((candidate) => candidate.slot === "side" && candidate.part === part);
      const component = entry?.component;
      if (typeof component === "function" || (component !== null && typeof component === "object")) {
        const pane = h(component as never, {
          session: nativeSessionId,
          conversation: mainConversation,
          piece: [] as string[],
          onPiece: (): void => undefined,
          key: `${mode}:${nativeSessionId}`,
        });
        if (mode === "terminal") {
          nativeView = pane;
        } else {
          const tell = deps.mainConversationOf ?? realMainConversationOf;
          const capture =
            tell === null || tell === undefined
              ? null
              : h(tell as never, {
                  session: nativeSessionId,
                  onTold: (told: { main?: unknown } | null): void => {
                    const next = typeof told?.main === "string" ? told.main : undefined;
                    if (next !== mainConversation) setMainConversation(next);
                  },
                });
          nativeView = capture === null ? pane : [capture, pane];
        }
      }
    }
  }

  const icons: Record<string, unknown> = {};
  for (const name of WORKBENCH_APP_ICONS) {
    const icon = workbenchWebIcon(name);
    if (icon !== undefined) icons[name] = icon;
  }

  const renderedTree = WorkbenchApp(
    {
      locale,
      theme,
      snapshot,
      search,
      wsFilter,
      showBotSessions,
      expandedBots,
      selection: effectiveSelection,
      mode,
      inspTab,
      memTab,
      inspectorOpen,
      header,
      conventions,
      conventionsDraft: layerDrafts[conventionLayer] ?? null,
      layered,
      conventionLayer,
      profileNameDraft,
      profileDraft,
      cognition,
      selectedHistoryName,
      pendingChecksDone,
      cognitionDraft,
      editingCognition,
      reflectionPendingBotId,
      pendingDrafts,
      expandedEpisodeIds,
      episodeEventsById,
      handoffBotId,
      confirmingArchiveRecordId: confirmingArchiveFor,
      confirmingArchiveExecId,
      archivedTasksExpanded,
      paletteOpen,
      paletteQuery,
      paletteHighlight,
      paletteItems,
      modal,
      modalValues,
      error,
      notice,
      rolloverNotice,
      nativeView,
      homeHref: deps.homeHref ?? workbenchHomeHref(),
    },
    {
      h,
      locale,
      icons,
      onSearch: setSearch,
      onToggleBotSessions: () => setShowBotSessions(!showBotSessions),
      onOpenNewWorkspace: () => {
        setModal({ kind: "newWorkspace" });
        setModalValues(initialWorkbenchAppModalValues);
      },
      onOpenNewBot: () => {
        setModal({ kind: "newBot", mode: snapshot !== null && snapshot.workspaces.length > 0 ? "existing" : "new" });
        setModalValues({
          ...initialWorkbenchAppModalValues,
          workspacePick: snapshot?.workspaces[0]?.workspace.workspaceId ?? "",
        });
      },
      onOpenNewAgentSession: (workspaceId) => {
        setModal({ kind: "newAgentSession", workspaceId });
        setModalValues(initialWorkbenchAppModalValues);
      },
      onSelectBot: selectBot,
      onSelectWorker: (botId, execId) => {
        setEditingCognition(false);
        setConfirmingArchiveExecId(null);
        setSelection({ kind: "worker", botId, execId });
      },
      onSelectAgentSession: selectAgentByRecord,
      onArchiveAgentSession: requestArchiveAgent,
      onConfirmArchive: confirmArchiveAgent,
      onCancelArchive: cancelArchiveAgent,
      onSelectWorkspace: selectWorkspace,
      onToggleWorkspaceFilter: (workspaceId) =>
        setWsFilter(wsFilter === workspaceId ? null : workspaceId),
      onClearWorkspaceFilter: () => setWsFilter(null),
      onToggleBotWorkers: (botId) =>
        setExpandedBots(
          expandedBots.includes(botId)
            ? expandedBots.filter((id) => id !== botId)
            : [...expandedBots, botId],
        ),
      onMode: openMode,
      onInspTab: setInspTab,
      onMemTab: (tab) => {
        setEditingCognition(false);
        setMemTab(tab);
      },
      onToggleInspector: () => setInspectorOpen(!inspectorOpen),
      onToggleTheme: () => setTheme(theme === "dark" ? "light" : "dark"),
      onSetLocale: setLocaleAndPersist,
      onOpenPalette: () => {
        setPaletteOpen(true);
        setPaletteHighlight(0);
      },
      onPaletteQuery: (query) => {
        setPaletteQuery(query);
        setPaletteHighlight(0);
      },
      onPaletteRun: runPaletteItem,
      onPaletteIndex: setPaletteHighlight,
      onClosePalette: () => {
        setPaletteOpen(false);
        setPaletteQuery("");
      },
      onSaveConventions: saveConventions,
      onConventionsDraft: (content) =>
        setLayerDrafts({ ...layerDrafts, [conventionLayer]: content }),
      onConventionLayer: (layer) => setConventionLayer(layer),
      onBotNameDraft: (value) => setProfileNameDraft(value),
      onBotProfileDraft: (value) => setProfileDraft(value),
      onSaveBotProfile: saveBotProfile,
      onSelectHistory: (name) => setSelectedHistoryName(name),
      onRollbackCognition: rollbackCognition,
      onCognitionDraft: (content) => setCognitionDraft(content),
      onSaveCognition: saveCognitionManual,
      onStartEditCognition: () => setEditingCognition(true),
      onCancelEditCognition: () => {
        setEditingCognition(false);
        setCognitionDraft(null);
      },
      onPendingDraft: (checkId, patch) => {
        const next: PendingCheckDraft = {
          ...pendingDrafts[checkId],
          ...(patch.layer !== undefined ? { layer: patch.layer } : {}),
          ...(patch.text !== undefined ? { text: patch.text } : {}),
        };
        setPendingDrafts({ ...pendingDrafts, [checkId]: next });
      },
      onApprovePendingCheck: (botId, checkId, layer, text) =>
        resolvePendingCheckAction(botId, checkId, "approve", layer, text),
      onDismissPendingCheck: (botId, checkId) => resolvePendingCheckAction(botId, checkId, "dismiss"),
      onExpandEpisode: expandEpisode,
      onRequestReflection: requestReflectionNow,
      onRollover: requestRollover,
      onCancelDelegation: cancelDelegation,
      onArchiveDelegation: requestArchiveDelegation,
      onConfirmArchiveDelegation: confirmArchiveDelegation,
      onCancelArchiveDelegation: cancelArchiveDelegation,
      onToggleArchivedTasks: () => setArchivedTasksExpanded(!archivedTasksExpanded),
      onTogglePendingCheck: (checkId) =>
        setPendingChecksDone(
          pendingChecksDone.includes(checkId)
            ? pendingChecksDone.filter((id) => id !== checkId)
            : [...pendingChecksDone, checkId],
        ),
      onHandoffBotChange: setHandoffBotId,
      onHandOffAgentSession: handOffAgent,
      onModalField: (field, value) => setModalValues({ ...modalValues, [field]: value }),
      onModalMode: (modeValue) => {
        if (modal !== null && modal.kind === "newBot") setModal({ kind: "newBot", mode: modeValue });
      },
      onSubmitModal: submitModal,
      onCloseModal: () => setModal(null),
    },
  );
  // Everything mounted below this root (the placed SessionFrame's Bot
  // header item, memory side pane and composer badge) reads this
  // context and stands down; the app's own inspector owns that state.
  return h(WorkbenchStandaloneProvider as never, { value: true }, renderedTree);
}
